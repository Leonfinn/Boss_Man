// Merge train (BOS-1366, DR-059) through the real landing code and the real check queue (PGlite), with a fake runner that models
// git: each prepared commit holds the tickets of its base plus its own, its tree is that set, and finish pushes only when main's
// tip is the expected base (if given) and merging the ticket onto main still gives the checked tree. The test plays the check
// runner too, passing or failing queued jobs by the tickets in their tree.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "15";
  process.env.BOSSMAN_MERGE_RETARGET_MS = "15";
  process.env.BOSSMAN_TRAIN_TRIAL_MIN_MS = "15";
});
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { createLeader } from "../src/leader.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { activity, checkJobs, decisions, projects, reviewRequests, settings, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { GATE_FAULT_PROBE_MS } from "../src/services/gate-fault-hold.js";
import { holdView } from "../src/services/review-holds.js";
import { checkQueue } from "../src/services/check-queue.js";
import { MAINTENANCE_KEY } from "../src/services/maintenance.js";
import { newestSeatHold } from "../src/services/merge-line.js";
import { resetTrains, trainFor } from "../src/services/merge-train.js";
import { DEC16_LINE } from "./fixtures/merge-line-15-16-dec.js";
import { DEC21_INCIDENT } from "./fixtures/merge-line-21-dec.js";
import { REPLAY_ROWS } from "./fixtures/merge-line-21-22-dec.js";
import { DEC25_INCIDENT } from "./fixtures/merge-line-24-25-dec.js";

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let app: ReturnType<typeof buildApp> | undefined;
let leaderOn = true;
const APP_MASTER = { version: 1, key: randomBytes(32) };
beforeAll(async () => {
  shared = await sharedDatabase();
});
/** Every check-runner loop a test started: stopped after each test, so a failed test's loop can't run the next test's jobs. */
const loops: Array<() => void> = [];
afterEach(async () => {
  for (const stop of loops.splice(0)) stop();
  await new Promise((resolve) => setTimeout(resolve, 50));
});
afterAll(async () => {
  await (await app)?.app.close();
  await shared.close();
});

const DIFF: WorkspaceDiff = { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/src/a.ts b/src/a.ts", truncated: false };
const hex = (n: number) => n.toString(16).padStart(40, "0");

/** A model of the repo: commits hold a set of tickets; a tree is the sorted set. */
function fakeGit() {
  let n = 1;
  const commits = new Map<string, { base: string | null; has: string[] }>();
  const root = hex(n++);
  commits.set(root, { base: null, has: [] });
  const g = {
    main: root,
    pushes: [] as Array<{ ticket: string; commit: string; parent: string | null }>,
    seen: [] as Array<{ phase: string; ticket: string; base?: string; expectBase?: string }>,
    /** Pairs of tickets whose changes conflict. */
    clashes: [] as Array<[string, string]>,
    /** BOS-1515: who had a trial merge on main, and whether the runner answers it. */
    trials: [] as string[],
    clashUnknown: false,
    /** BOS-4982: why the gate couldn't renumber a migration, sent with a trial's clash when set. */
    clashWhy: "",
    /** BOS-1604: tickets whose next finish pushes but whose answer is lost. */
    cutOff: new Set<string>(),
    /** BOS-4262: while set, every push after the first `refuseFrom` is refused with these words. */
    refuse: null as string | null,
    refuseFrom: 0,
    refused: [] as string[],
    clashesOnMain: (ticket: string) => g.clashes.some(([x, y]) => (x === ticket && g.has(g.main).includes(y)) || (y === ticket && g.has(g.main).includes(x))),
    treeOf: (has: string[]) => `tree:${[...has].sort().join(",")}`,
    has: (c: string) => commits.get(c)?.has ?? [],
    onMain(c: string): boolean {
      for (let x: string | null = c; x; x = commits.get(x)?.base ?? null) if (x === g.main) return true;
      return false;
    },
    prepare(ticket: string, base?: string) {
      const on = base ?? g.main;
      if (!commits.has(on) || !g.onMain(on)) return { status: "main_moved" };
      if (g.clashes.some(([x, y]) => (x === ticket && g.has(on).includes(y)) || (y === ticket && g.has(on).includes(x)))) return { status: "conflicts", files: ["src/a.ts"] };
      const has = [...new Set([...g.has(on), ticket])];
      const commit = hex(n++);
      commits.set(commit, { base: on, has });
      return { status: "prepared", commit, tree: g.treeOf(has), targetSha: on, branchSha: DIFF.head };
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
      return { status: "merged", commit: pushed, checked: { sha: commit, tree, ms: 0 } };
    },
    /** Someone lands work outside the train (a hand merge). */
    outside(name: string) {
      const c = hex(n++);
      commits.set(c, { base: g.main, has: [...g.has(g.main), name] });
      g.main = c;
    },
  };
  return g;
}

async function setup(opts: { train?: boolean; features?: string[]; slots?: number; unprovenCap?: number; sweepLimits?: { resumeRestartsAtOnce: number; restartCapMaxHoldMs?: number } } = {}) {
  await shared.reset();
  resetTrains();
  leaderOn = true;
  const { db } = shared;
  const mkApp = () => buildApp({ db, master: APP_MASTER, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", leader: { ...createLeader(), isLeader: () => leaderOn }, ...(opts.sweepLimits ? { sweepLimits: opts.sweepLimits } : {}) });
  let built = await (app ??= mkApp());
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/customer-app.git", verifyCommand: "pnpm test" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const git = fakeGit();
  const names = new Map<string, string>(); // ticket id -> A, B, C
  /** BOS-4520: main's first-parent log the fake runner answers with, newest first. `hold` keeps the reply until released. */
  const mainLog = {
    commits: [] as Array<{ sha: string; at: string; subject?: string; message?: string; files?: string[] }>,
    asks: [] as Array<string[] | undefined>,
    hold: false,
    held: [] as Array<() => void>,
  };
  const connect = (b: typeof built) =>
    b.runners.connect(
      reg.runnerId,
      (c: RunnerCommand) => {
        const reply = (data: unknown) => queueMicrotask(() => b.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
        if (c.type === "workspace.diff") reply(DIFF);
        if (c.type === "workspace.carried") reply({ carried: [] });
        if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
        if (c.type === "workspace.mainLog") {
          const cmd = c as Extract<RunnerCommand, { type: "workspace.mainLog" }>;
          mainLog.asks.push(cmd.filesFor);
          const want = new Set(cmd.filesFor ?? []);
          const answer = () => reply({ commits: mainLog.commits.map((m) => ({ sha: m.sha, at: m.at, subject: m.subject ?? "main", message: m.message ?? "main", ...(want.has(m.sha) ? { files: m.files ?? [] } : {}) })) });
          if (mainLog.hold) mainLog.held.push(answer);
          else answer();
        }
        // BOS-1515: the read-only trial merge on main (clash-check). `clashUnknown` plays a runner that can't tell (an error).
        if (c.type === "workspace.clash") {
          const who = names.get((c as unknown as { ticketId: string }).ticketId)!;
          git.trials.push(who);
          if (git.clashUnknown) queueMicrotask(() => b.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: false, error: "no copy of that repo" }));
          else reply({ clashes: git.clashesOnMain(who), files: git.clashesOnMain(who) ? ["src/a.ts"] : [], ...(git.clashesOnMain(who) && git.clashWhy ? { why: git.clashWhy } : {}) });
        }
        if (c.type === "workspace.merge") {
          const x = c as unknown as { ticketId: string; phase?: string; tree?: string; commit?: string; base?: string; expectBase?: string };
          const who = names.get(x.ticketId)!;
          git.seen.push({ phase: x.phase ?? "", ticket: who, ...(x.base ? { base: x.base } : {}), ...(x.expectBase ? { expectBase: x.expectBase } : {}) });
          const refusal = x.phase === "finish" && git.pushes.length >= git.refuseFrom ? git.refuse : null;
          if (refusal) {
            git.refused.push(who);
            queueMicrotask(() => b.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: false, error: refusal }));
            return true;
          }
          const out = x.phase === "prepare" ? git.prepare(who, x.base) : git.finish(who, x.commit!, x.tree!, x.expectBase);
          // BOS-1604: the push happened, but the answer never comes back (the runner was updated mid-merge).
          if (x.phase === "finish" && git.cutOff.delete(who)) queueMicrotask(() => b.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: false, error: "The runner restarted." }));
          else reply(out);
        }
        return true;
      },
      opts.features ?? ["carried-check", "check-jobs", "merge-base", "merge-pin"],
    );
  connect(built);
  await db.insert(settings).values({ key: "check_queue_mode", value: "server" });
  await db.insert(settings).values({ key: "check_slots", value: opts.slots ?? 3 });
  // BOS-3859: these landings are about stacks of three, so the unproven cap is lifted unless a test asks for the real one.
  await db.insert(settings).values({ key: "merge_train_unproven_cap", value: opts.unprovenCap ?? 20 });
  if (opts.train !== false) await db.insert(settings).values({ key: "merge_train", value: true });
  const ticket = async (name: string) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Ticket ${name}`, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    names.set(t.id, name);
    return t.id;
  };
  const waitFor = async (what: () => Promise<boolean> | boolean, ms = 8000) => {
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
  const outcome = async (id: string, ms = 15000) => {
    let out: string | undefined;
    await waitFor(async () => {
      const { landing } = (await req("GET", `/api/tickets/${id}/landing`)).json() as { landing?: { state: string; outcome: string } };
      if (landing?.state === "finished") out = landing.outcome;
      return !!out;
    }, ms);
    return out;
  };
  /** Plays the check runner: queued jobs pass, except while `fails(tickets in tree, ticket name, run number)` says so. */
  let stop = false;
  const runs = new Map<string, number>();
  /** `fails` may also return null: leave that job running for now (a slow check). */
  const runJobs = (fails: (has: string[], who: string, run: number) => boolean | null, opts: { log?: (has: string[], who: string, run: number) => string } = {}) => {
    void (async () => {
      while (!stop) {
        // Running too: a dispatcher pump (after a cancel, BOS-1504) may have sent a job to the fake runner, which ignores it.
        const queued = await db.select().from(checkJobs).where(and(inArray(checkJobs.state, ["queued", "running"]), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt));
        for (const j of queued) {
          const who = names.get(j.ticketId!)!;
          const run = (runs.get(who) ?? 0) + 1;
          const has = j.tree.replace(/^tree:/, "").split(",");
          const bad = fails(has, who, run);
          if (bad === null) continue;
          runs.set(who, run);
          await db.update(checkJobs).set({ state: bad ? "failed" : "passed", exitCode: bad ? 1 : 0, logTail: bad ? (opts.log?.(has, who, run) ?? "1 test failed") : "ok", startedAt: new Date(), endedAt: new Date() }).where(and(eq(checkJobs.id, j.id), inArray(checkJobs.state, ["queued", "running"])));
        }
        await new Promise((r) => setTimeout(r, 30));
      }
    })();
    const end = () => {
      stop = true;
    };
    loops.push(end);
    return end;
  };
  const events = async (id: string, event: string) => (await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_line")))).map((r) => r.detail as Record<string, unknown>).filter((d) => d.event === event);
  /** When the ticket's first merge_line row of this event was written. */
  const eventAt = async (id: string, event: string) => (await db.select({ at: activity.at, detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_line"))).orderBy(asc(activity.at))).find((r) => (r.detail as { event: string }).event === event)?.at;
  /** The real server_status service (the wiring in app.ts). */
  const status = async () => (await built.serverStatus.status(company.id)) as { mergeTrain: Array<Record<string, unknown>> | null };
  /** BOS-3955 restart rule: the server stops, its in-memory train is lost, and a fresh copy boots on the same database and runner. */
  const restart = async () => {
    leaderOn = false;
    expect(await waitFor(() => built.review.runningMerges().length === 0, 10_000)).toBe(true);
    await built.app.close();
    resetTrains();
    leaderOn = true;
    app = undefined;
    built = await (app = mkApp());
    connect(built);
    return built;
  };
  return {
    db,
    git,
    mainLog,
    ticket,
    approve,
    outcome,
    waitFor,
    runJobs,
    runs,
    names,
    events,
    eventAt,
    status,
    restart,
    get review() {
      return built.review;
    },
    get sweeps() {
      return built.sweeps;
    },
    companyId: company.id,
    workerId: worker.id,
    req,
  };
}

/** Approve in this order, each one once the one before has prepared, so the train's order is the approval order. */
async function approveInOrder(c: Awaited<ReturnType<typeof setup>>, ids: string[]) {
  for (const id of ids) {
    const who = c.names.get(id)!;
    await c.approve(id);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === who))).toBe(true);
  }
}

describe("merge train landings (BOS-1366)", () => {
  it("checks each ticket on main plus the ones ahead and lands them in order, each push a fast-forward to the checked commit", async () => {
    const c = await setup();
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await approveInOrder(c, [a, b, d]);
    // Every member is prepared before any check runs: B on A, C on B.
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 3)).toBe(true);
    const trees = (await c.db.select().from(checkJobs).orderBy(asc(checkJobs.queuedAt))).map((j) => j.tree);
    expect(trees).toEqual(["tree:A", "tree:A,B", "tree:A,B,C"]);
    const stop = c.runJobs(() => false);
    expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged", "merged"]);
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B", "C"]);
    // Each push is the prepared commit itself on top of the one before: main only ever gets a checked tree.
    for (let i = 1; i < c.git.pushes.length; i++) expect(c.git.pushes[i]!.parent).toBe(c.git.pushes[i - 1]!.commit);
    expect(c.git.has(c.git.main).sort()).toEqual(["A", "B", "C"]);
    // One check each: a landing ahead spoiled nothing behind it.
    expect([...c.runs.values()]).toEqual([1, 1, 1]);
    expect(c.git.seen.filter((s) => s.phase === "finish").every((s) => !!s.expectBase)).toBe(true);
  });

  it("records each merge-queue base on check_jobs and updates it when a ticket ahead drops out and the copy behind rebuilds on a new base (BOS-4943)", async () => {
    const c = await setup();
    const mainStart = c.git.main;
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await approveInOrder(c, [a, b, d]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 3)).toBe(true);

    const initial = await c.db.select().from(checkJobs).orderBy(asc(checkJobs.queuedAt));
    const jobA = initial.find((j) => j.ticketId === a)!;
    const jobB = initial.find((j) => j.ticketId === b)!;
    const jobC1 = initial.find((j) => j.ticketId === d)!;
    // Each stacked merge job records its exact merge-queue base (main for A, A's prepared commit for B, B's prepared commit for C).
    expect(jobA.mergeBase).toBe(mainStart);
    expect(jobB.mergeBase).toBe(jobA.commit);
    expect(jobC1.mergeBase).toBe(jobB.commit);

    // B fails its check and drops out of the merge queue; C must restack onto A and its new check job must record A's commit as mergeBase.
    const stop = c.runJobs((has, who) => who === "B" || (who === "C" && has.includes("B")));
    expect(await c.outcome(b)).toBe("verify_failed");
    expect([await c.outcome(a), await c.outcome(d)]).toEqual(["merged", "merged"]);
    stop();

    const cJobs = await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, d)).orderBy(asc(checkJobs.enqueuedAt));
    const cPassed = cJobs.find((j) => j.state === "passed")!;
    expect(cPassed).toBeDefined();
    expect(cPassed.commit).not.toBe(jobC1.commit);
    expect(cPassed.mergeBase).toBe(jobA.commit);
    expect(cPassed.mergeBase).not.toBe(jobB.commit);
  });

  it("never reuses another ticket's narrowed merge pass on the same tree when mergeBase differs (BOS-4943)", async () => {
    const c = await setup();
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);

    // 1. Server ticket B passes stacked on web ticket A (tree:A,B, mergeBase = A's commit), before A's check finishes.
    let failA = false;
    const stop = c.runJobs((_has, who) => {
      if (who === "B") return false;
      return failA ? true : null;
    });
    expect(
      await c.waitFor(async () => {
        const rows = await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, b));
        return rows.some((j) => j.tree === "tree:A,B" && j.state === "passed");
      }),
    ).toBe(true);

    // 2. A fails its own check (every time) and leaves the merge queue; B rebuilds on main, passes, and lands.
    failA = true;
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["verify_failed", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B"]);
    const landedB = c.git.main;
    const runsABeforeRetry = c.runs.get("A") ?? 0;
    const queuedEventsBefore = (await c.events(a, "check_queued")).length;

    // 3. A is moved back to review and approved again unchanged. Preparing A on main=B yields the same tree ("tree:A,B")
    //    as B's earlier stacked pass, but with mergeBase = B's landed commit. A must NOT reuse B's pass: it must run its
    //    own check again and stay unpushed when that check fails.
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a));
    await c.approve(a);
    expect(await c.waitFor(() => (c.runs.get("A") ?? 0) > runsABeforeRetry)).toBe(true);
    expect(
      await c.waitFor(async () => (await c.db.select().from(tickets).where(eq(tickets.id, a)))[0]?.systemState === "in_progress" && c.review.runningMerges().length === 0),
    ).toBe(true);
    stop();

    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B"]);
    const aJobsOnB = (await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, a))).filter((j) => j.tree === "tree:A,B");
    expect(aJobsOnB.length).toBeGreaterThanOrEqual(1);
    expect(aJobsOnB[0]!.mergeBase).toBe(landedB);
    expect(aJobsOnB[0]!.state).toBe("failed");
    const newQueued = (await c.events(a, "check_queued")).slice(queuedEventsBefore);
    expect(newQueued.length).toBeGreaterThanOrEqual(1);
    expect(newQueued[0]!.reused).toBeUndefined();
  });

  it("after a server restart, members behind the head keep their queued or running merge jobs instead of cancelling or re-queuing (BOS-4943)", async () => {
    const c = await setup({ slots: 3 });
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    const now = Date.now();
    await c.db.insert(reviewRequests).values([
      { ticketId: a, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(now - 180_000) },
      { ticketId: b, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(now - 120_000) },
      { ticketId: d, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(now - 60_000) },
    ]);
    await approveInOrder(c, [a, b, d]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 3)).toBe(true);

    const before = await c.db.select().from(checkJobs);
    const jobA = before.find((j) => j.ticketId === a)!;
    const jobB = before.find((j) => j.ticketId === b)!;
    const jobC = before.find((j) => j.ticketId === d)!;
    expect(jobA.mergeBaseTree).toBeNull();
    expect(jobB.mergeBaseTree).toBe("tree:A");
    expect(jobC.mergeBaseTree).toBe("tree:A,B");

    // Simulate B already running on a worker while C is still queued.
    await c.db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.id, jobB.id));
    await c.restart();
    expect(await c.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 3, waiting: 0 });

    // Wait until all three have re-prepared (A gets a brand-new commit id, so B and C get new mergeBase commit ids)
    // and re-joined their existing jobs via check_queued.
    expect(
      await c.waitFor(async () => (await c.events(a, "check_queued")).length >= 2 && (await c.events(b, "check_queued")).length >= 2 && (await c.events(d, "check_queued")).length >= 2),
    ).toBe(true);

    // Every member still has exactly its original merge job — neither cancelled nor re-queued.
    const afterResume = await c.db.select().from(checkJobs);
    expect(afterResume.filter((j) => j.ticketId === a)).toHaveLength(1);
    expect(afterResume.filter((j) => j.ticketId === b)).toHaveLength(1);
    expect(afterResume.filter((j) => j.ticketId === d)).toHaveLength(1);
    expect(afterResume.find((j) => j.ticketId === b)!.state).toBe("running");
    expect(afterResume.find((j) => j.ticketId === d)!.state).toBe("queued");
    expect((await c.events(b, "check_queued"))[1]!.reused).toBe(true);
    expect((await c.events(d, "check_queued"))[1]!.reused).toBe(true);

    const stop = c.runJobs(() => false);
    expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged", "merged"]);
    stop();

    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B", "C"]);
    const finalJobs = await c.db.select().from(checkJobs);
    expect(finalJobs.filter((j) => j.ticketId === a)).toHaveLength(1);
    expect(finalJobs.filter((j) => j.ticketId === b)).toHaveLength(1);
    expect(finalJobs.filter((j) => j.ticketId === d)).toHaveLength(1);
  }, 60_000);

  it("after a server restart, a member behind the head whose check already passed reuses that pass instead of checking again (BOS-4943)", async () => {
    const c = await setup({ slots: 2 });
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    const now = Date.now();
    await c.db.insert(reviewRequests).values([
      { ticketId: a, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(now - 120_000) },
      { ticketId: b, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(now - 60_000) },
    ]);
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);

    // B's stacked check finishes and passes while A's check stays unfinished.
    let passA = false;
    const stop = c.runJobs((_has, who) => (who === "B" ? false : passA ? false : null));
    expect(
      await c.waitFor(async () => (await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, b)))[0]?.state === "passed"),
    ).toBe(true);
    expect(c.runs.get("B")).toBe(1);

    // Restart while A is still unchecked and B is passed waiting on A.
    await c.restart();
    expect(await c.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 2, waiting: 0 });
    expect(
      await c.waitFor(async () => (await c.events(a, "check_queued")).length >= 2 && (await c.events(b, "check_queued")).length >= 2),
    ).toBe(true);

    // B reused its passed job even though A got a new commit id on re-prepare.
    expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, b))).toHaveLength(1);
    expect((await c.events(b, "check_queued"))[1]!.reused).toBe(true);

    passA = true;
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    stop();

    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B"]);
    expect(c.runs.get("B")).toBe(1);
    expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, b))).toHaveLength(1);
  }, 60_000);

  it("across two server restarts with the head landing in between, a member behind keeps its running or queued merge job (BOS-4943)", async () => {
    for (const bState of ["running", "queued"] as const) {
      const c = await setup({ slots: 2 });
      const [a, b] = [await c.ticket("A"), await c.ticket("B")];
      const now = Date.now();
      await c.db.insert(reviewRequests).values([
        { ticketId: a, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(now - 120_000) },
        { ticketId: b, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(now - 60_000) },
      ]);
      await approveInOrder(c, [a, b]);
      expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);

      const jobB0 = (await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, b)))[0]!;
      if (bState === "running") {
        await c.db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.id, jobB0.id));
      }

      // First restart: A gets a new commit id on re-prepare; B reuses its existing job via mergeBaseTree.
      await c.restart();
      expect(await c.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 2, waiting: 0 });
      expect(
        await c.waitFor(async () => (await c.events(a, "check_queued")).length >= 2 && (await c.events(b, "check_queued")).length >= 2),
      ).toBe(true);
      expect((await c.events(b, "check_queued"))[1]!.reused).toBe(true);
      expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, b))).toHaveLength(1);

      // A passes and lands its rebuilt commit onto main while B's check stays unfinished (running or queued).
      let passB = false;
      const stop = c.runJobs((_has, who) => (who === "A" ? false : passB ? false : null));
      expect(await c.outcome(a)).toBe("merged");

      // Second restart while B is now alone on main (headed by A's rebuilt landed commit) and its check is still running or queued.
      await c.restart();
      expect(await c.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 1, waiting: 0 });
      expect(await c.waitFor(async () => (await c.events(b, "check_queued")).length >= 3)).toBe(true);

      const bJobsAfter2 = await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, b));
      expect(bJobsAfter2).toHaveLength(1);
      expect(bJobsAfter2[0]!.id).toBe(jobB0.id);
      expect(bJobsAfter2[0]!.state).toBe(bState);
      expect((await c.events(b, "check_queued"))[2]!.reused).toBe(true);

      // Now finish B's single merge job and land B cleanly.
      passB = true;
      expect(await c.outcome(b)).toBe("merged");
      stop();

      expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B"]);
      expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, b))).toHaveLength(1);
    }
  }, 60_000);

  it("the unproven cap (BOS-3859): C gets no seat and no check while A and B are both unproven, then is checked on A and B and lands in order", async () => {
    const c = await setup({ unprovenCap: 2 });
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await approveInOrder(c, [a, b]);
    // BOS-3940: an idle slot lifts the cap, so the third of three slots is taken by another check (queued and running here):
    // nothing is idle, and the cap holds C out as before.
    const other = await c.ticket("X");
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, other));
    const { job } = await checkQueue(c.db).enqueue({ companyId: row!.companyId, projectId: row!.projectId, ticketId: other, kind: "pre_review", scope: "quick", commit: "cx", tree: "tx", priority: 1 });
    await c.db.update(checkJobs).set({ state: "running", startedAt: new Date(), lastOutputAt: new Date() }).where(eq(checkJobs.id, job.id));
    await c.approve(d);
    // C waits for a seat: nothing of C is prepared, and no merge check job exists for it.
    expect(await c.waitFor(async () => (await c.events(d, "hold_started")).some((e) => e.hold === "train"))).toBe(true);
    expect(c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "C")).toBe(false);
    expect((await c.db.select().from(checkJobs).where(eq(checkJobs.kind, "merge"))).length).toBe(2);
    // Once A's check passes C takes the seat (stacked on B), is checked once, and the three land in order.
    const stop = c.runJobs(() => false);
    expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged", "merged"]);
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B", "C"]);
    expect([...c.runs.values()]).toEqual([1, 1, 1]);
  });

  // BOS-3940 (7 Dec 10:00): two members waited on GitHub, three tickets waited for a seat, and most check slots were idle.
  // BOS-4581: with 2+ slots one stays open for incoming quick checks, so a genuinely spare slot needs 4 here.
  it("an idle check slot lifts the unproven cap: C is seated and prepared on B while A and B are unproven and a fourth slot beyond the kept quick-check slot is free", async () => {
    const c = await setup({ unprovenCap: 2, slots: 4 });
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await approveInOrder(c, [a, b]);
    await c.approve(d);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "C"))).toBe(true);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 3)).toBe(true);
    const stop = c.runJobs(() => false);
    expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged", "merged"]);
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B", "C"]);
  });

  it("a real failure in the middle: B is sent back after one re-run, C restacks onto A and lands", async () => {
    const c = await setup();
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await approveInOrder(c, [a, b, d]);
    // B's own check always fails; C's check fails while B is in its tree (B broke it), passes without B.
    const stop = c.runJobs((has, who) => who === "B" || (who === "C" && has.includes("B")));
    expect(await c.outcome(b)).toBe("verify_failed");
    expect([await c.outcome(a), await c.outcome(d)]).toEqual(["merged", "merged"]);
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "C"]);
    expect(c.git.has(c.git.main).sort()).toEqual(["A", "C"]);
    expect(c.runs.get("B")).toBe(2); // the one re-run
    expect(await c.events(b, "rerun")).toEqual([expect.objectContaining({ passed: false })]);
    // C was never sent back for B's failure.
    expect((await c.events(d, "restacked")).length).toBeGreaterThan(0);
    const [cRow] = await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, d));
    expect(cRow!.state).toBe("done");
  });

  it("a flaky failure costs one re-run of that ticket and no restart behind it, and is recorded", async () => {
    const c = await setup();
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    const stop = c.runJobs((_has, who, run) => who === "A" && run === 1);
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    stop();
    expect(c.runs.get("A")).toBe(2);
    expect(c.runs.get("B")).toBe(1);
    expect(await c.events(a, "rerun")).toEqual([expect.objectContaining({ passed: true })]);
    expect(await c.events(b, "restacked")).toEqual([]);
    // The flaky pass is visible on the ticket, not just in the numbers.
    const lines = (await c.db.select({ summary: activity.summary }).from(activity).where(eq(activity.ticketId, a))).map((r) => r.summary);
    expect(lines.some((s) => /flaky failure/.test(s ?? ""))).toBe(true);
  });

  it("BOS-4356: a tree that already failed a merge check before a server restart gets no second automatic re-run after restart", async () => {
    const c = await setup();
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 1)).toBe(true);
    const [job] = await c.db.select().from(checkJobs);
    // The first failure on this tree and command, from before the restart: the new server process has no train.rerun flag.
    await c.db.insert(checkJobs).values({
      companyId: job!.companyId,
      projectId: job!.projectId,
      ticketId: a,
      kind: "merge",
      scope: "full",
      commit: job!.commit,
      tree: job!.tree,
      command: job!.command,
      state: "failed",
      exitCode: 1,
      reason: "The check failed with exit code 1.",
      logTail: "1 test failed",
      queuedAt: new Date(Date.now() - 60_000),
      startedAt: new Date(Date.now() - 50_000),
      endedAt: new Date(Date.now() - 10_000),
    });
    const stop = c.runJobs(() => true);
    expect(await c.outcome(a)).toBe("verify_failed");
    stop();
    expect(c.runs.get("A")).toBe(1);
    expect(await c.events(a, "rerun")).toEqual([]);
    expect((await c.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, a), eq(checkJobs.tree, job!.tree)))).length).toBe(2);
  });

  it("BOS-4356: a prior timed-out merge job does not count as a failed attempt, so a real first failure still gets its one re-run", async () => {
    const c = await setup();
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 1)).toBe(true);
    const [job] = await c.db.select().from(checkJobs);
    await c.db.insert(checkJobs).values({
      companyId: job!.companyId,
      projectId: job!.projectId,
      ticketId: a,
      kind: "merge",
      scope: "full",
      commit: job!.commit,
      tree: job!.tree,
      command: job!.command,
      state: "failed",
      exitCode: null,
      reason: "The check ran past its time limit and was stopped.",
      logTail: "",
      queuedAt: new Date(Date.now() - 60_000),
      startedAt: new Date(Date.now() - 50_000),
      endedAt: new Date(Date.now() - 10_000),
    });
    const stop = c.runJobs((_has, _who, run) => run === 1);
    expect(await c.outcome(a)).toBe("merged");
    stop();
    expect(c.runs.get("A")).toBe(2);
    expect(await c.events(a, "rerun")).toEqual([expect.objectContaining({ passed: true })]);
  });

  it("a clash with a ticket ahead doesn't send the one behind back: it waits to land on main alone, which is the real answer", async () => {
    const c = await setup();
    c.git.clashes.push(["A", "B"]);
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await c.approve(a);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "A"))).toBe(true);
    await c.approve(b);
    // A's check fails for real, so A never lands; B, clean on main alone, lands.
    const stop = c.runJobs((_has, who) => who === "A");
    expect(await c.outcome(a)).toBe("verify_failed");
    expect(await c.outcome(b)).toBe("merged");
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B"]);
    // B's first try was stacked on A; the one that landed was on main.
    const bPrepares = c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === "B");
    expect(bPrepares[0]!.base).toBeDefined();
    // BOS-1518: right after the stacked clash it is asked on main alone; clean there, so it waits rather than goes back.
    expect(bPrepares[1]!.base).toBeUndefined();
    expect(bPrepares.at(-1)!.base).toBeUndefined();
    // BOS-1515 (B1): the hold to land alone is on the merge line, naming A and the files, and is a hold of its own.
    expect(await c.events(b, "train_clash")).toEqual([expect.objectContaining({ on: "ahead", action: "land_alone", with: [expect.objectContaining({ ticketId: a, title: "Ticket A" })], files: ["src/a.ts"] })]);
    expect((await c.events(b, "hold_started")).map((d) => d.note)).toContain("waiting to land on main alone, after the merges ahead in the merge queue");
  });

  it("B1: a ticket held to land alone shows in server_status mergeTrain with the ticket it clashed with and the files (BOS-1515)", async () => {
    const c = await setup({ slots: 2 });
    c.git.clashes.push(["A", "B"]);
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await c.approve(a);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "A"))).toBe(true);
    await c.approve(b);
    let stop = () => {};
    try {
      expect(await c.waitFor(async () => (await c.events(b, "train_clash")).length === 1)).toBe(true);
      const [p] = (await c.status()).mergeTrain ?? [];
      expect(p).toMatchObject({ project: "Customer app", seats: 2, heldAlone: [{ ticketId: b, clashWith: [expect.any(String)], files: ["src/a.ts"], passed: 0, holdsLine: false, since: expect.any(String) }] });
      // A fails for real and leaves; B, clean on main alone, lands.
      stop = c.runJobs((_has, who) => who === "A");
      expect([await c.outcome(a), await c.outcome(b)]).toEqual(["verify_failed", "merged"]);
    } finally {
      stop();
    }
  });

  it("B2: when the ticket ahead lands, a ticket held alone whose clash is now on main goes back at once, while a later one is still seated (BOS-1515)", async () => {
    const c = await setup({ slots: 2, features: ["carried-check", "check-jobs", "merge-base", "merge-pin", "clash-check"] });
    c.git.clashes.push(["A", "B"]);
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await c.approve(a);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "A"))).toBe(true);
    await c.approve(b);
    expect(await c.waitFor(async () => (await c.events(b, "train_clash")).length === 1)).toBe(true);
    // C takes the free seat past B, stacked on A.
    await c.approve(d);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "C"))).toBe(true);
    // While A is unlanded, main hasn't moved: B has just been tried on main alone (clean), so no trial runs and it waits.
    expect(c.git.trials).not.toContain("B");
    // C's check is slow: it stays running until released, so C is still seated when A lands.
    const stuckOnC = { hold: true };
    const stop = c.runJobs((_has, who) => (who === "C" && stuckOnC.hold ? null : false));
    // A lands; B's next trial clashes on main and it goes back with the file, without ever being seated as head.
    expect(await c.outcome(a)).toBe("merged");
    expect(await c.outcome(b)).toBe("conflicts");
    const [sent] = (await c.events(b, "train_clash")).filter((e) => e.on === "main");
    expect(sent).toMatchObject({ action: "sent_back", files: ["src/a.ts"], with: [expect.objectContaining({ ticketId: a })] });
    expect(await c.events(b, "attempt_failed")).toEqual([expect.objectContaining({ reason: "conflict" })]);
    expect(c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === "B").length).toBe(2);
    const [bRow] = await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, b));
    expect(bRow!.state).toBe("in_progress");
    // C had not landed when B went back.
    expect(await c.eventAt(d, "merged")).toBeUndefined();
    stuckOnC.hold = false;
    expect(await c.outcome(d)).toBe("merged");
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "C"]);
  }, 30_000);

  it("B2: a ticket waiting for a seat that already clashes with main goes back without taking a seat (BOS-1515)", async () => {
    const c = await setup({ slots: 1, features: ["carried-check", "check-jobs", "merge-base", "merge-pin", "clash-check"] });
    c.git.outside("X");
    c.git.clashes.push(["X", "B"]);
    c.git.clashWhy = "real code conflicts too: src/a.ts";
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await c.approve(a);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "A"))).toBe(true);
    await c.approve(b);
    expect(await c.outcome(b)).toBe("conflicts");
    // BOS-4982: the author is told the file, and why the gate couldn't renumber the migration itself.
    const sentBack = (await c.db.select({ note: wakes.note }).from(wakes).where(eq(wakes.ticketId, b))).map((w) => w.note).join("\n");
    expect(sentBack).toContain("your branch conflicts with main in: src/a.ts. The gate tried to renumber the migration itself and refused: real code conflicts too: src/a.ts.");
    expect(c.git.seen.filter((s) => s.ticket === "B")).toEqual([]);
    expect(await c.events(b, "train_clash")).toEqual([expect.objectContaining({ on: "main", action: "sent_back", with: [], files: ["src/a.ts"] })]);
    const stop = c.runJobs(() => false);
    expect(await c.outcome(a)).toBe("merged");
    stop();
  });

  it("B2: a runner that can't tell (an error, or no clash-check) never sends a waiting ticket back (BOS-1515)", async () => {
    for (const opts of [{ unknown: true, features: ["carried-check", "check-jobs", "merge-base", "merge-pin", "clash-check"] }, { unknown: false, features: ["carried-check", "check-jobs", "merge-base", "merge-pin"] }]) {
      const c = await setup({ slots: 1, features: opts.features });
      c.git.clashUnknown = opts.unknown;
      c.git.outside("X");
      c.git.clashes.push(["X", "B"]);
      const [a, b] = [await c.ticket("A"), await c.ticket("B")];
      await c.approve(a);
      expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "A"))).toBe(true);
      await c.approve(b);
      // It waits for its seat as before, and gets the real answer when seated (prepare on main).
      if (opts.unknown) expect(await c.waitFor(() => c.git.trials.includes("B"))).toBe(true);
      else expect(await c.waitFor(async () => (await c.events(b, "hold_started")).length > 0)).toBe(true);
      expect(await c.events(b, "train_clash")).toEqual([]);
      const stop = c.runJobs(() => false);
      expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "conflicts"]);
      stop();
      expect(c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "B")).toBe(true);
      expect(await c.events(b, "train_clash")).toEqual([]);
    }
  }, 30_000);

  it("a clash with main itself is sent back at once, not after the train drains (BOS-1518)", async () => {
    const c = await setup();
    c.git.outside("X");
    c.git.clashes.push(["A", "B"], ["X", "B"]);
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await c.approve(a);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "A"))).toBe(true);
    await c.approve(b);
    // No check runs yet: A's check stays queued, so the train can't drain. B must still get its answer now.
    expect(await c.outcome(b)).toBe("conflicts");
    expect(c.git.pushes).toEqual([]);
    expect((await c.db.select({ s: checkJobs.state }).from(checkJobs).where(eq(checkJobs.ticketId, a)))[0]?.s).toBe("queued");
    // One stacked try, one on main alone, and no check job or head-only wait for B.
    const bPrepares = c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === "B");
    expect(bPrepares.map((s) => !!s.base)).toEqual([true, false]);
    expect((await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, b))).length).toBe(0);
    expect((await c.events(b, "hold_started")).filter((d) => /main alone/.test(String(d.note)))).toEqual([]);
    const stop = c.runJobs(() => false);
    expect(await c.outcome(a)).toBe("merged");
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
  });

  it("a member moved out of review gives up its seat at once: its check is cancelled and the ones behind restack and land (BOS-1504)", async () => {
    const c = await setup();
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await approveInOrder(c, [a, b, d]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 3)).toBe(true);
    // Sent back by hand while its check waits: no check result will ever come for it.
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a));
    expect(await c.waitFor(async () => (await c.db.select({ s: checkJobs.state }).from(checkJobs).where(eq(checkJobs.ticketId, a)))[0]?.s === "cancelled"), "A's job cancelled").toBe(true);
    const stop = c.runJobs(() => false);
    expect(await c.outcome(a), "A's outcome").toBe("check_stuck");
    expect([await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged"]);
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B", "C"]);
    expect(c.git.has(c.git.main).sort()).toEqual(["B", "C"]);
    expect(c.runs.get("A")).toBeUndefined();
    expect((await c.events(b, "restacked")).length).toBeGreaterThan(0);
    expect(await c.events(a, "check_ended")).toEqual([expect.objectContaining({ why: "the ticket left review" })]);
  }, 60_000);

  it("main moving outside the train: the head prepares again on the new main and everyone behind restacks, then all land", async () => {
    const c = await setup();
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);
    c.git.outside("X");
    const stop = c.runJobs(() => false);
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    stop();
    expect(c.git.has(c.git.main).sort()).toEqual(["A", "B", "X"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B"]);
  });

  it("a push that lands while its answer is cut off (BOS-1604, 15 Nov): the ticket behind lands, with no restack loop", async () => {
    const c = await setup();
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);
    // A's finish reaches main, then the runner goes away before it answers: A's landing ends without "merged" and A leaves
    // the train, its commit (now main's tip) marked lost. Before the fix B then went stale at every poll, for ever.
    c.git.cutOff.add("A");
    const stop = c.runJobs(() => false);
    expect(await c.outcome(b)).toBe("merged");
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B"]);
    expect(c.git.has(c.git.main).sort()).toEqual(["A", "B"]);
    // B restacked once (its base A left the train), then landed on main = A.
    expect((await c.events(b, "restacked")).length).toBe(1);
  }, 60_000);

  it("turning the switch off mid-train: members already in it still land on their exact base, a new arrival takes today's path", async () => {
    const c = await setup();
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);
    await c.db.update(settings).set({ value: false }).where(eq(settings.key, "merge_train"));
    await c.approve(d);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "C"))).toBe(true);
    const stop = c.runJobs(() => false);
    expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged", "merged"]);
    stop();
    const finishes = c.git.seen.filter((s) => s.phase === "finish");
    expect(finishes.filter((s) => s.ticket !== "C").every((s) => !!s.expectBase)).toBe(true);
    expect(c.git.seen.filter((s) => s.ticket === "C").some((s) => s.base || s.expectBase)).toBe(false);
    expect(c.git.has(c.git.main).sort()).toEqual(["A", "B", "C"]);
  });

  it("turning the switch off stops a seated member that has to restack: it lands the old way, not stacked again (BOS-1604)", async () => {
    const c = await setup();
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);
    // 15 Nov: the owner unticks the switch while B is seated. A then fails for real and leaves, so B must prepare again.
    await c.db.update(settings).set({ value: false }).where(eq(settings.key, "merge_train"));
    const stop = c.runJobs((_has, who) => who === "A");
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["verify_failed", "merged"]);
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B"]);
    // B's first prepare was stacked on A (train); after the restack it took today's path: no base, no expectBase.
    const bSeen = c.git.seen.filter((s) => s.ticket === "B");
    expect(bSeen[0]!.base).toBeDefined();
    expect(bSeen.filter((s) => s.phase === "finish").some((s) => s.expectBase)).toBe(false);
    expect((await c.events(b, "restacked")).length).toBe(1);
  }, 60_000);

  it("with the switch off, or a runner without merge-base, merges as before: no base or expectBase is ever sent", async () => {
    for (const opts of [{ train: false }, { features: ["carried-check", "check-jobs"] }]) {
      const c = await setup(opts);
      const a = await c.ticket("A");
      await c.approve(a);
      const stop = c.runJobs(() => false);
      expect(await c.outcome(a)).toBe("merged");
      stop();
      expect(c.git.seen.some((s) => s.base || s.expectBase)).toBe(false);
      expect(await c.events(a, "restacked")).toEqual([]);
    }
  });
});

// BOS-4520 (21 Dec 18:02, fixture test/fixtures/merge-line-21-dec.ts): the ticket at the head of the merge queue failed its
// merge check on a site test that nothing main gained since the check started touched, while the member ahead of it was still
// being checked (until 18:41:23). It waited for that member to pass, then was re-run on the newer main (queued 18:41:27,
// failed 18:44:30) and only then were the checks stacked on it restarted (18:44:31-38). A failing test that main's new
// commits don't touch cannot be fixed by a re-run on the newer main: once the failure stands (every member ahead has passed,
// or this member is the head) send it back at the first failure without its one flaky re-run, and the stack behind restarts
// at once. A failure a member ahead could have caused keeps today's wait/restack (DR-059 attribution); a test main touched,
// an unknown main-log answer and main's own red (BOS-3983) keep today's handling too.
describe("merge train: a failed test main's new commits don't touch is sent back at once (BOS-4520)", () => {
  const SITE_TEST = "apps/site/test/site.test.ts";
  const SITE_LOG = [
    "FAIL  whole-repo tests (apps/site, 4 files) (exit 1)",
    "       FAIL  test/site.test.ts > carries no owner address",
    "      AssertionError: expected '172.17.0.1' not to match /owner address/",
    "check-quick: FAILED",
  ].join("\n");
  const features = ["carried-check", "check-jobs", "merge-base", "merge-pin", "main-log"];
  const oldMain = () => ({ sha: "1".repeat(40), at: new Date(Date.now() - 3_600_000).toISOString(), files: [] });

  for (const slots of [1, 3, 5]) {
    it(`replay of the 21 Dec 18:02 fixture row at ${slots} slot${slots > 1 ? "s" : ""}: the failed head waits for the member ahead, is then sent back at once with no re-run, and the checks stacked behind it restart`, async () => {
      const c = await setup({ slots, features });
      c.mainLog.commits.push(oldMain());
      expect(DEC21_INCIDENT.ahead).toHaveLength(1);
      const aheadName = DEC21_INCIDENT.ahead[0]!;
      const who = [...DEC21_INCIDENT.ahead, DEC21_INCIDENT.head, ...DEC21_INCIDENT.stacked];
      expect(DEC21_INCIDENT.stacked).toHaveLength(3);
      const ids: string[] = [];
      for (const w of who) ids.push(await c.ticket(w));
      const [aheadId, head, ...stacked] = ids;
      // Approve in the recorded order, waiting for each to join the queue (prepared with a seat, or waiting for one) before the next.
      for (const [i, id] of ids.entries()) {
        await c.approve(id);
        const name = who[i]!;
        expect(await c.waitFor(async () => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === name) || (await c.events(id, "hold_started")).some((e) => e.hold === "train"))).toBe(true);
      }
      const seated = who.slice(0, Math.min(slots, who.length));
      expect(await c.waitFor(async () => (await c.db.select().from(checkJobs).where(eq(checkJobs.kind, "merge"))).length === seated.length)).toBe(true);
      let releaseAhead = false;
      let headLeft = false;
      // The member ahead stays checking until released. The head fails on the site test. The checks stacked behind the head on
      // its tree stay checking until it has left, then pass on their fresh checks.
      const stop = c.runJobs(
        (_has, ticket) => {
          if (ticket === aheadName) return releaseAhead ? false : null;
          if (ticket === DEC21_INCIDENT.head) return true;
          return headLeft ? false : null;
        },
        { log: (_has, ticket) => (ticket === DEC21_INCIDENT.head ? SITE_LOG : "1 test failed") },
      );
      // While the member ahead is still checking, the head is held: its failure may be theirs, so it is not sent back yet.
      if (seated.includes(DEC21_INCIDENT.head)) {
        expect(await c.waitFor(async () => (await c.db.select({ state: checkJobs.state }).from(checkJobs).where(and(eq(checkJobs.ticketId, head!), eq(checkJobs.kind, "merge"))))[0]?.state === "failed")).toBe(true);
      }
      // test-lines-ok: a "nothing happens yet" wait while the member ahead is still checking; there is no event for the absence of a send-back
      await new Promise((r) => setTimeout(r, 200));
      expect(await c.events(head!, "attempt_failed")).toEqual([]);
      expect(await c.events(head!, "rerun")).toEqual([]);
      expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, head!)))[0]!.state).toBe("review");
      // The member ahead passes: nothing is left ahead of the head, so it is sent back at once without its automatic re-run.
      releaseAhead = true;
      expect(await c.outcome(aheadId!)).toBe("merged");
      expect(await c.outcome(head!)).toBe("verify_failed");
      expect(c.runs.get(DEC21_INCIDENT.head)).toBe(1);
      expect(await c.events(head!, "rerun")).toEqual([]);
      expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, head!)))[0]!.state).toBe("in_progress");
      // The checks stacked behind it restart without it straight away: seated ones restack and requeue, waiting ones take a fresh seat.
      headLeft = true;
      for (const id of stacked) {
        const ticket = c.names.get(id)!;
        const wasSeated = seated.includes(ticket);
        if (wasSeated) {
          expect(await c.waitFor(async () => (await c.events(id, "restacked")).length > 0 && (await c.events(id, "check_queued")).length >= 2 && c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === ticket).length >= 2)).toBe(true);
        } else {
          expect(await c.waitFor(async () => (await c.events(id, "check_queued")).length >= 1 && c.git.seen.some((s) => s.phase === "prepare" && s.ticket === ticket))).toBe(true);
        }
        expect(await c.outcome(id)).toBe("merged");
        expect(await c.events(id, "attempt_failed")).toEqual([]);
        if (wasSeated) expect((await c.events(id, "restacked")).length).toBeGreaterThan(0);
      }
      expect(c.mainLog.asks.length).toBeGreaterThanOrEqual(1);
      stop();
    }, 60_000);
  }

  it("a cancel_merge while the main-log read is in flight: the ticket stays in review and is not sent back (BOS-4336)", async () => {
    const c = await setup({ slots: 1, features });
    c.mainLog.commits.push(oldMain());
    c.mainLog.hold = true;
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 1)).toBe(true);
    const stop = c.runJobs((_has, who, run) => who === "A" && run === 1, { log: () => SITE_LOG });
    expect(await c.waitFor(() => c.mainLog.held.length === 1)).toBe(true);
    await c.review.cancelMerge(a, { by: "the owner", companyId: c.companyId });
    // Release the held main-log answer only after the cancel, so the send-back would run on the stale decision.
    c.mainLog.held.splice(0).forEach((release) => release());
    expect(await c.outcome(a)).toBe("check_stuck");
    stop();
    expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, a)))[0]!.state).toBe("review");
    expect(await c.events(a, "attempt_failed")).toEqual([]);
    expect(c.runs.get("A")).toBe(1);
    expect(await c.events(a, "rerun")).toEqual([]);
  }, 30_000);

  it("a failure on a test main's new commits do touch still re-runs as today (the one automatic re-run stays for it)", async () => {
    const c = await setup({ features });
    const touched = "2".repeat(40);
    c.mainLog.commits.push({ sha: touched, at: new Date(Date.now() + 60_000).toISOString(), files: [SITE_TEST] }, oldMain());
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 1)).toBe(true);
    const stop = c.runJobs((_has, who, run) => who === "A" && run === 1, { log: () => SITE_LOG });
    expect(await c.outcome(a)).toBe("merged");
    stop();
    expect(c.runs.get("A")).toBe(2);
    expect(await c.events(a, "rerun")).toEqual([expect.objectContaining({ passed: true })]);
  }, 60_000);

  it("an unknown main-log answer (a runner without main-log) still gets the one automatic re-run, as today", async () => {
    const c = await setup({ features: features.filter((f) => f !== "main-log") });
    c.mainLog.commits.push(oldMain());
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 1)).toBe(true);
    const stop = c.runJobs((_has, who, run) => who === "A" && run === 1, { log: () => SITE_LOG });
    expect(await c.outcome(a)).toBe("merged");
    stop();
    expect(c.runs.get("A")).toBe(2);
    expect(await c.events(a, "rerun")).toEqual([expect.objectContaining({ passed: true })]);
  }, 60_000);

  it("a ticket ahead that broke the test: the ticket behind waits and is never sent back, then restacks without it and lands", async () => {
    let releaseA = false;
    const c = await setup({ slots: 3, features });
    c.mainLog.commits.push(oldMain());
    const a = await c.ticket("A");
    const b = await c.ticket("B");
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);
    // A (ahead) is still checking. B fails the same site test; main didn't touch it, but A could have caused it.
    const stop = c.runJobs(
      (_has, who, run) => (who === "A" ? (releaseA ? true : null) : run === 1 ? true : false),
      { log: () => SITE_LOG },
    );
    expect(await c.waitFor(() => c.runs.get("B") === 1)).toBe(true);
    expect(await c.events(b, "attempt_failed")).toEqual([]);
    expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, b)))[0]!.state).toBe("review");
    // A fails too and is sent back at once (it is the head); B restacks without A, its fresh check passes and it lands uncharged.
    releaseA = true;
    expect(await c.outcome(a)).toBe("verify_failed");
    expect(await c.outcome(b)).toBe("merged");
    stop();
    expect(await c.events(a, "rerun")).toEqual([]);
    expect(await c.events(b, "rerun")).toEqual([]);
    expect(await c.events(b, "attempt_failed")).toEqual([]);
    expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, b)))[0]!.state).toBe("done");
    expect((await c.events(b, "restacked")).length).toBeGreaterThan(0);
    const trees = (await c.db.select({ tree: checkJobs.tree }).from(checkJobs).where(eq(checkJobs.ticketId, b))).map((r) => r.tree);
    expect(trees.some((t) => t.includes("A"))).toBe(true);
    expect(trees.some((t) => !t.includes("A"))).toBe(true);
  }, 60_000);

  it("once every member ahead has passed, the member behind failing an untouched test is sent back at once without a re-run", async () => {
    let releaseA = false;
    const c = await setup({ slots: 3, features });
    c.mainLog.commits.push(oldMain());
    const a = await c.ticket("A");
    const b = await c.ticket("B");
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);
    const stop = c.runJobs(
      (_has, who, run) => (who === "A" ? (releaseA ? false : null) : run === 1 ? true : false),
      { log: () => SITE_LOG },
    );
    expect(await c.waitFor(() => c.runs.get("B") === 1)).toBe(true);
    // While A is still checking, B waits (attribution): it is not sent back yet.
    expect(await c.events(b, "attempt_failed")).toEqual([]);
    releaseA = true;
    expect(await c.outcome(a)).toBe("merged");
    expect(await c.outcome(b)).toBe("verify_failed");
    stop();
    expect(c.runs.get("B")).toBe(1);
    expect(await c.events(b, "rerun")).toEqual([]);
    expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, b)))[0]!.state).toBe("in_progress");
  }, 60_000);

  it("main's own broken test still holds the ticket instead of sending it back when the shortcut fires (BOS-3983)", async () => {
    const c = await setup({ slots: 3, features });
    c.mainLog.commits.push(oldMain());
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 1)).toBe(true);
    await c.db.update(tickets).set({ diffFiles: ["apps/server/src/own.ts"] }).where(eq(tickets.id, a));
    const [row] = await c.db.select({ projectId: tickets.projectId, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, a));
    await c.db.update(projects).set({ mainState: "red", mainStateSince: new Date(Date.now() - 60_000) }).where(eq(projects.id, row!.projectId));
    await c.db.insert(activity).values({ companyId: row!.companyId, ticketId: a, kind: "main_red", summary: "main is red", detail: { projectId: row!.projectId, files: [SITE_TEST] } });
    const stop = c.runJobs(() => true, { log: () => SITE_LOG });
    expect(await c.outcome(a)).toBe("held");
    stop();
    expect(await c.events(a, "attempt_failed")).toEqual([]);
    expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, a)))[0]!.state).toBe("review");
    expect(c.runs.get("A")).toBe(1);
    const said = (await c.db.select({ summary: activity.summary }).from(activity).where(eq(activity.ticketId, a))).map((r) => r.summary ?? "");
    expect(said.some((s) => /main's own broken test/.test(s))).toBe(true);
  }, 60_000);

  it("server restart partway through the wait: a stacked failure is not sent back, and after the restart it lands without a bounce", async () => {
    let releaseA = false;
    const c = await setup({ slots: 3, features });
    c.mainLog.commits.push(oldMain());
    const a = await c.ticket("A");
    const b = await c.ticket("B");
    await c.db.insert(reviewRequests).values([
      { ticketId: a, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 120_000) },
      { ticketId: b, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 60_000) },
    ]);
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);
    // A (head) is still checking. B fails the same site test: it waits on A rather than being sent back.
    const stop = c.runJobs(
      (has, who, run) => (who === "A" ? (releaseA ? true : null) : run === 1 ? true : false),
      { log: () => SITE_LOG },
    );
    expect(await c.waitFor(() => c.runs.get("B") === 1)).toBe(true);
    expect(await c.events(b, "attempt_failed")).toEqual([]);
    // Server restarts partway through the wait: in-memory train lost, approved merges resumed on the new copy.
    await c.restart();
    const resumed = await c.sweeps.resumeMergesOnPromotion(new Date());
    expect(resumed.started).toBeGreaterThan(0);
    // A fails too and is sent back at once; B's fresh check passes and it lands without ever being sent back.
    releaseA = true;
    expect(await c.outcome(a)).toBe("verify_failed");
    expect(await c.outcome(b)).toBe("merged");
    stop();
    expect(await c.events(b, "attempt_failed")).toEqual([]);
    expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, b)))[0]!.state).toBe("done");
    expect(await c.events(a, "rerun")).toEqual([]);
  }, 90_000);
});

// BOS-4792 (25 Dec, BOS-3722): a merge that did not compile was checked twice, 80 minutes in all.
describe("merge train: a check that failed to compile gets no second try on the same code (BOS-4792)", () => {
  const COMPILE_ERROR = "src/scheduler.ts(10,5): error TS2304: Cannot find name 'reviewing'.";
  const compileLogs = {
    "the quick check": ["FAIL  typecheck @boss-man/server (exit 2)", `      ${COMPILE_ERROR}`, "SKIP  tests related to @boss-man/server changes: a typecheck failed, so this merge check ends without it", "check-quick: FAILED"].join("\n"),
    "the full check": [COMPILE_ERROR, "check-all: step typecheck:server took 40s (exit 2, at 00:12:00 UTC)", "SKIP  build, tests, ShellCheck, shell tests: a typecheck failed"].join("\n"),
  };
  const mergeJobs = (c: Awaited<ReturnType<typeof setup>>, id: string) => c.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, id), eq(checkJobs.kind, "merge")));

  for (const [name, log] of Object.entries(compileLogs)) {
    it(`${name}: a failed typecheck sends the ticket back with the compile error, and nothing is queued a second time`, async () => {
      const c = await setup();
      const a = await c.ticket("A");
      await c.approve(a);
      expect(await c.waitFor(async () => (await mergeJobs(c, a)).length === 1)).toBe(true);
      const stop = c.runJobs(() => true, { log: () => log });
      expect(await c.outcome(a)).toBe("verify_failed");
      stop();
      expect(await mergeJobs(c, a)).toHaveLength(1);
      expect(await c.events(a, "rerun")).toEqual([]);
      expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, a)))[0]!.state).toBe("in_progress");
      const notes = (await c.db.select({ text: ticketMessages.text }).from(ticketMessages).where(eq(ticketMessages.ticketId, a))).map((m) => m.text).join("\n");
      expect(notes).toContain("Merge check bounced");
      expect(notes).toContain(COMPILE_ERROR);
    }, 30_000);
  }

  const secondTries = {
    "a missing compiler": "FAIL  typecheck @boss-man/server (exit 127)\n      sh: 1: tsc: not found",
    "a failed install": "FAIL  install packages (fresh tree, no node_modules) (exit 1)\n      ERR_PNPM_FETCH_503",
    "a failed test that prints a compiler error": `PASS  typecheck @boss-man/server\nFAIL  tests related to @boss-man/server changes (exit 1)\n      ${COMPILE_ERROR}`,
  };
  for (const [name, log] of Object.entries(secondTries)) {
    it(`${name} still gets the one automatic second try`, async () => {
      const c = await setup();
      const a = await c.ticket("A");
      await c.approve(a);
      expect(await c.waitFor(async () => (await mergeJobs(c, a)).length === 1)).toBe(true);
      const stop = c.runJobs((_has, _who, run) => run === 1, { log: () => log });
      expect(await c.outcome(a)).toBe("merged");
      stop();
      expect(c.runs.get("A")).toBe(2);
      expect(await c.events(a, "rerun")).toEqual([expect.objectContaining({ passed: true })]);
    }, 30_000);
  }

  it("a compile failure is checked again when main has moved since, as a new merge and not as a flaky re-run", async () => {
    const c = await setup();
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await mergeJobs(c, a)).length === 1)).toBe(true);
    // Running, so the queued-wait refresh leaves it: main moves while this very tree is being checked.
    await c.db.update(checkJobs).set({ state: "running", startedAt: new Date(), lastOutputAt: new Date() }).where(eq(checkJobs.ticketId, a));
    c.git.outside("H");
    const stop = c.runJobs((_has, _who, run) => run === 1, { log: () => compileLogs["the quick check"] });
    expect(await c.outcome(a)).toBe("merged");
    stop();
    expect((await mergeJobs(c, a)).map((j) => j.tree).sort()).toEqual(["tree:A", "tree:A,H"]);
    expect(await c.events(a, "restacked")).toEqual([expect.objectContaining({ why: "main_moved" })]);
    expect(await c.events(a, "rerun")).toEqual([]);
  }, 30_000);

  for (const slots of [1, 3, 5]) {
    it(`behind the head at ${slots} slot${slots > 1 ? "s" : ""}: the member that does not compile is checked once and sent back, and the one behind it restacks and lands`, async () => {
      let releaseA = false;
      const c = await setup({ slots });
      const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
      await approveInOrder(c, [a]);
      await c.approve(b);
      expect(await c.waitFor(async () => (await c.events(b, "attempt")).length === 1)).toBe(true);
      await c.approve(d);
      const stop = c.runJobs((has, who) => (has.includes("B") ? true : who === "A" && !releaseA ? null : false), { log: () => compileLogs["the quick check"] });
      if (slots > 1) {
        expect(await c.waitFor(() => c.runs.get("B") === 1)).toBe(true);
        expect(await c.events(b, "attempt_failed")).toEqual([]);
      }
      releaseA = true;
      expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "verify_failed", "merged"]);
      stop();
      expect(await mergeJobs(c, b)).toHaveLength(1);
      expect(await c.events(b, "rerun")).toEqual([]);
      expect(await c.events(d, "attempt_failed")).toEqual([]);
      expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "C"]);
    }, 60_000);
  }

  for (const slots of [1, 3, 5]) {
    it(`replay of 25 Dec at ${slots} slot${slots > 1 ? "s" : ""}: one check for the merge that does not compile, and the three stacked behind it restack and land`, async () => {
      let releaseAhead = false;
      const c = await setup({ slots });
      const { ahead, uncompiled, behind } = DEC25_INCIDENT;
      const who = [...ahead, uncompiled, ...behind];
      const ids: string[] = [];
      for (const w of who) ids.push(await c.ticket(w));
      for (const [i, id] of ids.entries()) {
        await c.approve(id);
        expect(await c.waitFor(async () => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === who[i]) || (await c.events(id, "hold_started")).some((e) => e.hold === "train"))).toBe(true);
      }
      const stop = c.runJobs((has, w) => (has.includes(uncompiled) ? true : ahead.includes(w) && !releaseAhead ? null : false), { log: () => compileLogs["the full check"] });
      const failed = ids[ahead.length]!;
      if (slots > ahead.length) {
        expect(await c.waitFor(() => c.runs.get(uncompiled) === 1)).toBe(true);
        expect(await c.events(failed, "attempt_failed")).toEqual([]);
      }
      releaseAhead = true;
      const outcomes: Array<string | undefined> = [];
      // A member that looks between two failure reports is rebuilt twice for real and then backs off 15 s: wait past that.
      for (const id of ids) outcomes.push(await c.outcome(id, 40_000));
      stop();
      expect(outcomes).toEqual(["merged", "merged", "verify_failed", "merged", "merged", "merged"]);
      expect(await mergeJobs(c, failed)).toHaveLength(1);
      expect(await c.events(failed, "rerun")).toEqual([]);
      expect(c.git.pushes.map((p) => p.ticket)).toEqual([...ahead, ...behind]);
      for (const id of ids.slice(ahead.length + 1)) expect(await c.events(id, "attempt_failed")).toEqual([]);
    }, 60_000);
  }

  it("server restart while the member behind waits with its compile failure: the same tree is not queued a second time", async () => {
    let releaseA = false;
    const c = await setup();
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await c.db.insert(reviewRequests).values([
      { ticketId: a, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 120_000) },
      { ticketId: b, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 60_000) },
    ]);
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 2)).toBe(true);
    const stop = c.runJobs((_has, who) => (who === "B" ? true : releaseA ? false : null), { log: () => compileLogs["the full check"] });
    expect(await c.waitFor(async () => (await mergeJobs(c, b))[0]?.state === "failed")).toBe(true);
    await c.restart();
    const resumed = await c.sweeps.resumeMergesOnPromotion(new Date());
    expect(resumed.started).toBeGreaterThan(0);
    expect(await c.waitFor(() => c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === "B").length >= 2)).toBe(true);
    releaseA = true;
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "verify_failed"]);
    stop();
    expect(await mergeJobs(c, b)).toHaveLength(1);
    expect(await c.events(b, "rerun")).toEqual([]);
  }, 90_000);

  it("once sent back, a later approval of the same code is checked afresh", async () => {
    const c = await setup();
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await mergeJobs(c, a)).length === 1)).toBe(true);
    const stop = c.runJobs((_has, _who, run) => run === 1, { log: () => compileLogs["the quick check"] });
    expect(await c.outcome(a)).toBe("verify_failed");
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a));
    await c.approve(a);
    expect(await c.waitFor(async () => c.git.pushes.length === 1, 15_000)).toBe(true);
    stop();
    expect(await mergeJobs(c, a)).toHaveLength(2);
  }, 30_000);
});

// BOS-4336 (16 Dec 17:31 to 18:08): a retry_merge 11 to 16 s after a cancel_merge joined while the stopped landing still ran;
// the stopped one's exit then removed the new landing's place. BOS-4303's landing passed its check and then waited for a head
// turn it could never get, for 34 minutes, while retry_merge answered "already being checked and merged".
describe("merge train landings: a landing that no longer holds its place (BOS-4336)", () => {
  const trainOf = async (c: Awaited<ReturnType<typeof setup>>, id: string, seats = 3) => {
    const [row] = await c.db.select({ projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, id));
    return trainFor(row!.projectId, seats).train;
  };
  const jobsOf = async (c: Awaited<ReturnType<typeof setup>>, id: string) => c.db.select({ state: checkJobs.state }).from(checkJobs).where(eq(checkJobs.ticketId, id));

  // Rex's replay point: the live rows of BOS-4303 ("M" in the anonymised 15-16 Dec fixture). Its CEO stop at 17:30:44, the
  // retry's attempt 16 s later, and the stopped attempt's own exit (its GitHub wait ending) 15 s after that, while the retry's
  // check was queued: that exit removed the retry's place. The retry's check passed at 17:34:40 and nothing followed for 34
  // minutes, until the next stop at 18:08. The tests below drive that order through the real landing code.
  it("the fixture holds BOS-4303's stranded sequence: stop, retry, old exit, a pass, then 34 minutes of nothing", () => {
    // test-clock-ok: these times only pick rows out of the recorded 16 Dec fixture; they are never compared with the clock.
    const m = DEC16_LINE.filter((r) => r.who === "M" && r.at >= "2026-12-16T17:30:40Z" && r.at < "2026-12-16T18:10:00Z");
    expect(m.map((r) => r.event)).toEqual(["left", "check_ended", "attempt", "ci_wait_ended", "check_queued", "check_ended", "left", "attempt", "check_queued"]);
    const at = (i: number) => Date.parse(m[i]!.at);
    expect(at(2) - at(0)).toBeLessThan(20_000); // the retry, 16 s after the stop
    expect(at(3)).toBeGreaterThan(at(2)); // the stopped attempt's exit came after the retry had joined
    expect(m[5]!.passed).toBe(true);
    expect(at(6) - at(5)).toBeGreaterThan(30 * 60_000); // nothing between the pass and the next stop
  });

  // Dougal's point 2 and Rex's slot counts: the older landing ends while its check is still queued (no job is run here), not
  // when the job ends 30-50 min later, at 1, 3 and 5 merge slots, and the members behind still land.
  for (const slots of [1, 3, 5]) {
    it(`a newer attempt takes the place while the check is queued: the older landing ends at once, leaving the job and that place (${slots} slot${slots > 1 ? "s" : ""})`, async () => {
      const c = await setup({ slots });
      const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
      // A first; B and C join behind it (at 1 slot they wait for a seat rather than prepare).
      await approveInOrder(c, [a]);
      await c.approve(b);
      await c.approve(d);
      expect(await c.waitFor(async () => (await jobsOf(c, a)).length === 1)).toBe(true);
      expect(await c.waitFor(async () => (await c.events(b, "attempt")).length === 1 && (await c.events(d, "attempt")).length === 1)).toBe(true);
      const tr = await trainOf(c, a, slots);
      // The retry's join, as at 17:31:00: a newer attempt of A now holds A's place.
      tr.join(a, { priority: 1, place: 1, attempt: "retry-17-31" });
      const out = await c.outcome(a);
      expect(out, "ended while its check was still queued").toBeDefined();
      expect(out).not.toBe("merged");
      expect((await c.events(a, "check_ended")).some((e) => e.why === "the merge attempt no longer holds its place in the merge queue")).toBe(true);
      // The job is left for the newer attempt to reuse on the same tree, and the place is still the newer attempt's.
      expect((await jobsOf(c, a)).map((j) => j.state)).toEqual(["queued"]);
      expect(tr.attemptOf(a)).toBe("retry-17-31");
      expect(c.git.pushes).toEqual([]);
      // The newer attempt goes (as the real one would end); B and C restack without A and land.
      tr.leave(a, "retry-17-31");
      const stop = c.runJobs(() => false);
      expect([await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged"]);
      stop();
      expect(c.git.pushes.map((p) => p.ticket).sort()).toEqual(["B", "C"]);
    }, 60_000);
  }

  // Criterion 2 and Dougal's point 4: once a landing whose place is gone has ended with its reason, retry_merge is not
  // refused with "already being checked and merged": it starts a fresh attempt, which lands.
  it("its place gone while the check is queued: it ends at once with the reason, and retry_merge then starts a fresh attempt that lands", async () => {
    const c = await setup();
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await jobsOf(c, a)).length === 1)).toBe(true);
    const tr = await trainOf(c, a);
    // What the stopped attempt's exit did at 17:31:15: removed the place, naming no attempt (the old code's leave).
    tr.leave(a);
    expect(await c.outcome(a), "ended without any job running").toBeDefined();
    const said = await c.db.select({ kind: activity.kind, summary: activity.summary }).from(activity).where(eq(activity.ticketId, a));
    expect(said.some((r) => r.kind === "merge_failed" && r.summary.includes("lost its place in the merge queue"))).toBe(true);
    // The owner's approval above records no review row; the CEO's retry_merge asks for passed reviews, as on a real ticket.
    await c.db.insert(reviewRequests).values({ ticketId: a, kind: "code", round: 1, seq: 0, status: "approved", decidedAt: new Date() });
    const r = await c.review.retryMerge(a, { byAgentId: c.workerId, companyId: c.companyId });
    expect(r).toMatchObject({ state: "running" });
    const stop = c.runJobs(() => false);
    expect(await c.waitFor(async () => c.git.pushes.length === 1, 15_000)).toBe(true);
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
  }, 60_000);

  it("its place gone with no newer attempt holding it: it ends with the reason once its check is back, not waiting for ever", async () => {
    const c = await setup();
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 1)).toBe(true);
    const tr = await trainOf(c, a);
    // What the stopped landing's exit did to BOS-4303's place: removed it, naming no attempt (the old code's leave).
    tr.leave(a);
    const stop = c.runJobs(() => false);
    const out = await c.outcome(a);
    stop();
    expect(out, "ended, not left running").toBeDefined();
    expect(out).not.toBe("merged");
    expect(c.git.pushes).toEqual([]);
    const said = await c.db.select({ kind: activity.kind, summary: activity.summary }).from(activity).where(eq(activity.ticketId, a));
    expect(said.some((r) => r.kind === "merge_failed" && r.summary.includes("lost its place in the merge queue"))).toBe(true);
  }, 30_000);

  it("a newer attempt of the same ticket holds the place: the older landing stops quietly and leaves that place alone", async () => {
    const c = await setup();
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === 1)).toBe(true);
    const tr = await trainOf(c, a);
    tr.join(a, { priority: 1, place: 1, attempt: "newer" });
    const stop = c.runJobs(() => false);
    const out = await c.outcome(a);
    stop();
    expect(out).toBeDefined();
    expect(out).not.toBe("merged");
    expect(c.git.pushes).toEqual([]);
    // The older landing's exit kept the newer attempt's place: it is still in the train under that attempt.
    expect(tr.attemptOf(a)).toBe("newer");
    const said = await c.db.select({ kind: activity.kind, summary: activity.summary }).from(activity).where(eq(activity.ticketId, a));
    expect(said.some((r) => r.summary.includes("lost its place"))).toBe(false);
    tr.leave(a, "newer");
  }, 30_000);
});

const REFUSED = "Couldn't push the merge to main: remote: Permission to example/customer-app.git denied to bossman-bot.\nfatal: unable to access 'https://github.com/example/customer-app.git/': The requested URL returned error: 403";

type Harness = Awaited<ReturnType<typeof setup>>;

/** Ages the standing fault card's last probe so the next release pass probes, without waiting five minutes. */
async function probeDue(c: Harness) {
  const at = new Date(Date.now() - GATE_FAULT_PROBE_MS - 1000).toISOString();
  await c.db.execute(sql`update decisions set context = jsonb_set(context, '{fault,lastProbeAt}', to_jsonb(${at}::text)) where context->'fault'->>'kind' = 'shared-gate-fault'`);
}

const cardsOf = async (c: Harness) => (await c.db.select().from(decisions)).filter((d) => (d.context as { fault?: { kind?: string } }).fault?.kind === "shared-gate-fault");
const mergeStuckOf = async (c: Harness) => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("merge-stuck:"));
const allHeld = async (c: Harness, ids: string[]) => {
  for (const id of ids) if (!(await holdView(c.db, id))) return false;
  return true;
};
const idle = (c: Harness) => c.waitFor(() => c.review.runningMerges().length === 0, 15_000);

describe("a refused push with tickets already waiting in the merge queue (BOS-4262)", () => {
  // A refused probe moves on to the next ticket, so that one lands first; the others keep their places.
  for (const [slots, refusedProbes, order] of [1, 3, 5].flatMap((n) => [[n, 0, "ABCDEF"], [n, 1, "BACDEF"]] as const)) {
    it(`${slots} check slot${slots > 1 ? "s" : ""}, ${refusedProbes} refused probe: the first refusal holds all six under one card, and they land in the order ${order} once pushes work`, async () => {
      const c = await setup({ slots });
      const ids: string[] = [];
      for (const l of ["A", "B", "C", "D", "E", "F"]) ids.push(await c.ticket(l));
      c.git.refuse = REFUSED;
      // All six are in the merge queue before any push is tried: one seat (with a queued check) per slot, the rest waiting.
      const seated = Math.min(slots, ids.length);
      await approveInOrder(c, ids.slice(0, seated));
      for (const id of ids.slice(seated)) {
        await c.approve(id);
        expect(await c.waitFor(async () => (await c.events(id, "hold_started")).some((e) => e.hold === "train"))).toBe(true);
      }
      expect(await c.waitFor(async () => (await c.db.select().from(checkJobs)).length === seated)).toBe(true);
      const stop = c.runJobs(() => false);
      expect(await c.waitFor(() => allHeld(c, ids), 15_000)).toBe(true);
      expect(await idle(c)).toBe(true);
      expect(c.git.refused).toEqual(["A"]);
      expect(c.git.pushes).toEqual([]);
      expect(await cardsOf(c)).toHaveLength(1);
      expect(await mergeStuckOf(c)).toHaveLength(0);
      for (const id of ids) expect((await c.db.select().from(tickets).where(eq(tickets.id, id)))[0]!.systemState).toBe("review");

      const checks = () => [...c.runs.values()].reduce((n, r) => n + r, 0);
      const jobs = async () => (await c.db.select().from(checkJobs)).length;
      for (let n = 0; n < refusedProbes; n++) {
        const before = { checks: checks(), jobs: await jobs() };
        await probeDue(c);
        await c.review.releaseHolds();
        expect(await c.waitFor(() => c.git.refused.length === 2, 15_000)).toBe(true);
        expect(await idle(c)).toBe(true);
        expect(await c.waitFor(() => allHeld(c, ids), 15_000)).toBe(true);
        expect(c.git.refused).toEqual(["A", "A"]);
        // A probe reuses the passing check: it costs one push.
        expect({ checks: checks(), jobs: await jobs() }).toEqual(before);
        expect(await cardsOf(c)).toHaveLength(1);
      }

      c.git.refuse = null;
      await probeDue(c);
      await c.review.releaseHolds();
      expect(await c.waitFor(() => c.git.pushes.length === 6, 20_000)).toBe(true);
      stop();
      expect(c.git.pushes.map((p) => p.ticket).join("")).toBe(order);
      expect((await cardsOf(c))[0]!.status).toBe("withdrawn");
      expect(await mergeStuckOf(c)).toHaveLength(0);
    }, 90_000);
  }

  // The 21-22 Dec fixture's tickets in the order they entered the merge queue: its opening burst waits together, the rest
  // arrive while pushes are refused. Pre-review checks are queued alongside, and the test is the check runner. The whole 24 h
  // runs at 5 slots (the live setting); 1 and 3 slots take its first 24 arrivals, to keep the file's run time down.
  for (const [slots, take] of [[1, 24], [3, 24], [5, Infinity]] as const) {
    it(`live merge queue arrivals with pushes refused part-way, ${slots} check slot${slots > 1 ? "s" : ""}, ${take === Infinity ? "the whole 24 h" : `the first ${take}`}: one card, every queued check starts, no merge check waits behind a later-queued pre-review check, and all land in order`, async () => {
      const day = [...new Set(REPLAY_ROWS.filter((r) => r.event === "attempt").map((r) => r.who))];
      expect(day.length).toBeGreaterThan(30);
      const arrivals = day.slice(0, take);
      const burst = REPLAY_ROWS.filter((r) => r.event === "attempt" && r.at.startsWith("2026-12-21T13:14")).length;
      expect(burst).toBeGreaterThanOrEqual(8);
      const c = await setup({ slots });
      const ids: string[] = [];
      for (const who of arrivals) ids.push(await c.ticket(who));
      const [row] = await c.db.select().from(tickets).where(eq(tickets.id, ids[0]!));
      const queue = checkQueue(c.db);
      let preReviews = 0;
      const preReview = async () => {
        const id = await c.ticket(`pre${++preReviews}`);
        await queue.enqueue({ companyId: row!.companyId, projectId: row!.projectId, ticketId: id, kind: "pre_review", scope: "quick", commit: `c${preReviews}`, tree: `tree:pre${preReviews}`, priority: 1 });
      };

      const violations: string[] = [];
      const started = new Set<string>();
      let stopped = false;
      loops.push(() => (stopped = true));
      const checkRunner = async () => {
        while (!stopped) {
          await queue.claimNext(null, new Date(), c.companyId);
          const live = await c.db.select().from(checkJobs).where(inArray(checkJobs.state, ["queued", "running"]));
          const running = live.filter((j) => j.state === "running");
          for (const p of running.filter((j) => j.kind === "pre_review" && !started.has(j.id))) {
            // A free slot kept for quick checks is the one case a later pre-review check may start first.
            const reserved = slots >= 2 && running.filter((j) => j.kind === "merge").length >= slots - 1;
            if (!reserved && live.some((m) => m.kind === "merge" && m.state === "queued" && m.queuedAt < p.queuedAt)) violations.push(p.id);
          }
          for (const j of running) {
            started.add(j.id);
            await c.db.update(checkJobs).set({ state: "passed", exitCode: 0, logTail: "ok", endedAt: new Date() }).where(and(eq(checkJobs.id, j.id), eq(checkJobs.state, "running")));
          }
          await new Promise((r) => setTimeout(r, 150)); // test-lines-ok: the tick of the check runner's polling loop
        }
      };

      c.git.refuse = REFUSED;
      c.git.refuseFrom = 5;
      const approveAll = async (from: number, to: number) => {
        for (let i = from; i < to; i++) {
          // A ticket approved while the queue is paused is answered at once (200, held); one that joins the queue with 202.
          const res = await c.req("POST", `/api/tickets/${ids[i]}/review`, { verdict: "approved" });
          expect([200, 202], res.body).toContain(res.statusCode);
          expect(await c.waitFor(async () => (await holdView(c.db, ids[i]!)) !== null || (await c.events(ids[i]!, "hold_started")).length > 0 || c.git.seen.some((s) => s.ticket === arrivals[i]), 15_000)).toBe(true);
          if (i % 4 === 0) await preReview();
        }
      };
      await approveAll(0, burst);
      void checkRunner();
      expect(await c.waitFor(() => c.git.refused.length === 1, 30_000)).toBe(true);
      expect(await c.waitFor(() => allHeld(c, ids.slice(5, burst)), 30_000)).toBe(true);
      await approveAll(burst, ids.length);
      expect(await c.waitFor(() => allHeld(c, ids.slice(5)), 30_000)).toBe(true);
      expect(await idle(c)).toBe(true);
      expect(c.git.refused).toHaveLength(1);
      expect(await cardsOf(c)).toHaveLength(1);

      c.git.refuse = null;
      await probeDue(c);
      await c.review.releaseHolds();
      expect(await c.waitFor(() => c.git.pushes.length === arrivals.length, 300_000)).toBe(true);
      expect(await c.waitFor(async () => (await c.db.select().from(checkJobs).where(inArray(checkJobs.state, ["queued", "running"]))).length === 0, 15_000)).toBe(true);
      stopped = true;
      expect(c.git.pushes.map((p) => p.ticket)).toEqual(arrivals);
      expect(violations).toEqual([]);
      const jobs = await c.db.select().from(checkJobs);
      expect(jobs.filter((j) => j.state !== "cancelled" && !started.has(j.id))).toEqual([]);
      expect(jobs.filter((j) => j.kind === "pre_review").length).toBe(preReviews);
      expect((await cardsOf(c)).map((d) => d.status)).toEqual(["withdrawn"]);
      expect(await mergeStuckOf(c)).toHaveLength(0);
      // 50 s for the whole day here; the limit only catches a hang on a machine five times slower.
    }, 400_000);
  }

  // BOS-3925: heldBeforePush runs after the merge check passes and before workspace.merge finish pushes to main.
  // A gate fault opening mid-attempt stops a second ticket before push; and an open sign-off card added mid-probe
  // (while the probe's check is running) still stops the probe at heldBeforePush before pushing.
  it("BOS-3925 beforePush: a gate fault stops a ticket before push, and an open sign-off card added mid-probe still stops the probe before push", async () => {
    const c = await setup({ slots: 3 });
    const a = await c.ticket("A");
    const b = await c.ticket("B");
    const d = await c.ticket("D");
    c.git.refuse = REFUSED;
    await approveInOrder(c, [a, b]);
    let holdDCheck = true;
    const stop = c.runJobs((_has, who) => (holdDCheck && who === "D" ? null : false));
    expect(await c.waitFor(() => allHeld(c, [a, b]), 15_000)).toBe(true);
    expect(await idle(c)).toBe(true);
    // Only A attempted finish; B saw the gate fault at heldBeforePush and entered "Passed, held" with zero push attempts.
    expect(c.git.refused).toEqual(["A"]);
    expect(c.git.pushes).toEqual([]);
    expect(await cardsOf(c)).toHaveLength(1);

    // Approve D while the queue is paused (so D has no passed check yet), then block A and B with sign-off cards so
    // the next probe picks D and queues D's merge check.
    expect((await c.req("POST", `/api/tickets/${d}/review`, { verdict: "approved" })).statusCode).toBe(200);
    expect(await c.waitFor(() => allHeld(c, [a, b, d]), 15_000)).toBe(true);
    const [bSignoff] = await c.db
      .insert(decisions)
      .values([
        { companyId: c.companyId, kind: "question", question: "Owner sign-off for B", options: ["Approve and merge", "Send it back"], recommendedOption: "Approve and merge", tier: "owner", status: "open", context: { type: "risk_review", ticketId: b } },
        { companyId: c.companyId, kind: "question", question: "Owner sign-off for A", options: ["Approve and merge", "Send it back"], recommendedOption: "Approve and merge", tier: "owner", status: "open", context: { type: "risk_review", ticketId: a } },
      ])
      .returning();

    c.git.refuse = null;
    await probeDue(c);
    await c.review.releaseHolds();
    // Wait until D's probe has queued its merge check (past startLanding and landOnce's initial refuseIfHeld).
    expect(await c.waitFor(async () => (await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, d))).length > 0, 15_000)).toBe(true);

    // Now open a sign-off card on D while its check is still running, then let its check pass: heldBeforePush MUST stop D before finish.
    await c.db.insert(decisions).values({
      companyId: c.companyId,
      kind: "question",
      question: "Owner sign-off for D mid-probe",
      options: ["Approve and merge", "Send it back"],
      recommendedOption: "Approve and merge",
      tier: "owner",
      status: "open",
      context: { type: "risk_review", ticketId: d },
    });
    holdDCheck = false;
    expect(await idle(c)).toBe(true);
    expect(c.git.pushes).toEqual([]);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, d)))[0]!.mergeCommit).toBeNull();
    expect((await cardsOf(c))[0]!.status).toBe("open");

    // Withdraw B's sign-off card and probe again: B merges and withdraws the standing gate-fault card.
    await c.db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, bSignoff!.id));
    await probeDue(c);
    await c.review.releaseHolds();
    expect(await c.waitFor(() => c.git.pushes.length === 1, 20_000)).toBe(true);
    stop();
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B"]);
    expect((await cardsOf(c))[0]!.status).toBe("withdrawn");
  }, 60_000);
});

// BOS-4217: the reason a merge waits for a place is picked from live state and written on its merge-line hold, so the next
// reading can tell a full queue from busy check places, an update hold or a restart. These drive a real landing and read the
// recorded hold row.
describe("merge queue wait reasons recorded by a landing (BOS-4217)", () => {
  const holds = async (c: Awaited<ReturnType<typeof setup>>, id: string) =>
    (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_line"))).orderBy(asc(activity.at)))
      .map((r) => r.detail as Record<string, unknown>)
      .filter((d) => d.event === "hold_started" && d.hold === "train");
  const waitHold = (c: Awaited<ReturnType<typeof setup>>, id: string, why: string) => c.waitFor(async () => (await holds(c, id)).some((h) => h.why === why), 15_000);

  it.each([1, 3, 5])("a full queue at %i slot(s) records slots_full, never check_slots_full", async (slots) => {
    const c = await setup({ slots, unprovenCap: 20 });
    const seated: string[] = [];
    for (let i = 0; i < slots; i++) seated.push(await c.ticket(`S${i}`));
    const waiter = await c.ticket("W");
    await approveInOrder(c, seated);
    await c.approve(waiter);
    expect(await waitHold(c, waiter, "slots_full")).toBe(true);
    const hs = await holds(c, waiter);
    expect(hs.at(-1)).toMatchObject({ hold: "train", why: "slots_full" });
    expect(hs.some((h) => h.why === "check_slots_full")).toBe(false);
    expect(await newestSeatHold(c.db, waiter)).toMatchObject({ reason: "slots_full" });
    expect(hs.at(-1)!.note as string).toContain("merge queue");
  }, 60_000);

  it.each([3, 5])("busy check places at %i slot(s) record check_slots_full when the unproven cap holds a free place", async (slots) => {
    const c = await setup({ slots, unprovenCap: 1 });
    const a = await c.ticket("A");
    const b = await c.ticket("B");
    await approveInOrder(c, [a]);
    // Occupy the other check places (and the one kept for quick checks), so no check place is free for a new unproven merge.
    for (let i = 0; i < slots - 2; i++) {
      const x = await c.ticket(`X${i}`);
      const [row] = await c.db.select().from(tickets).where(eq(tickets.id, x));
      const { job } = await checkQueue(c.db).enqueue({ companyId: row!.companyId, projectId: row!.projectId, ticketId: x, kind: "pre_review", scope: "quick", commit: `cx${i}`, tree: `tx${i}`, priority: 1 });
      await c.db.update(checkJobs).set({ state: "running", startedAt: new Date(), lastOutputAt: new Date() }).where(eq(checkJobs.id, job.id));
    }
    await c.approve(b);
    expect(await waitHold(c, b, "check_slots_full")).toBe(true);
    expect((await holds(c, b)).at(-1)).toMatchObject({ hold: "train", why: "check_slots_full" });
    expect(await newestSeatHold(c.db, b)).toMatchObject({ reason: "check_slots_full" });
    // A holds a place, so it has no wait hold.
    expect(await holds(c, a)).toEqual([]);
  }, 60_000);

  it("an update hold that starts partway through a wait ends the full-queue hold and records update_hold", async () => {
    const c = await setup({ slots: 1, unprovenCap: 20 });
    const a = await c.ticket("A");
    const b = await c.ticket("B");
    await approveInOrder(c, [a]);
    await c.approve(b);
    expect(await waitHold(c, b, "slots_full")).toBe(true);
    const hold = { reason: "server update pending", since: new Date().toISOString(), deadline: new Date(Date.now() + 60 * 60_000).toISOString(), minutes: 60 };
    await c.db.insert(settings).values({ key: MAINTENANCE_KEY, value: hold });
    expect(await waitHold(c, b, "update_hold")).toBe(true);
    expect((await holds(c, b)).at(-1)).toMatchObject({ hold: "train", why: "update_hold", whyText: "server update pending" });
    expect(await newestSeatHold(c.db, b)).toMatchObject({ reason: "update_hold", detail: "server update pending" });
    const events = (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, b), eq(activity.kind, "merge_line"))).orderBy(asc(activity.at))).map((r) => (r.detail as { event: string }).event);
    expect(events).toEqual(expect.arrayContaining(["hold_started", "hold_ended"]));
    expect(events.lastIndexOf("hold_ended")).toBeLessThan(events.lastIndexOf("hold_started"));
  }, 60_000);

  it("a wrap-up hold that starts partway through a wait counts as update_hold, since it holds checks too", async () => {
    const c = await setup({ slots: 1, unprovenCap: 20 });
    const a = await c.ticket("A");
    const b = await c.ticket("B");
    await approveInOrder(c, [a]);
    await c.approve(b);
    expect(await waitHold(c, b, "slots_full")).toBe(true);
    const hold = { kind: "wrapup", reason: "asking agents to wrap up", since: new Date().toISOString(), deadline: new Date(Date.now() + 60 * 60_000).toISOString(), minutes: 60 };
    await c.db.insert(settings).values({ key: MAINTENANCE_KEY, value: hold });
    expect(await waitHold(c, b, "update_hold")).toBe(true);
    expect((await holds(c, b)).at(-1)).toMatchObject({ hold: "train", why: "update_hold", whyText: "asking agents to wrap up" });
    expect(await newestSeatHold(c.db, b)).toMatchObject({ reason: "update_hold", detail: "asking agents to wrap up" });
  }, 60_000);

  it("a head-only (clash) wait records held_alone, not another unnamed cause", async () => {
    const c = await setup({ slots: 2, unprovenCap: 20, features: ["carried-check", "check-jobs", "merge-base", "merge-pin", "clash-check"] });
    c.git.clashes.push(["A", "B"]);
    const a = await c.ticket("A");
    const b = await c.ticket("B");
    await c.approve(a);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "A"))).toBe(true);
    await c.approve(b);
    expect(await waitHold(c, b, "held_alone")).toBe(true);
    expect(await newestSeatHold(c.db, b)).toMatchObject({ reason: "held_alone" });
    const stop = c.runJobs((_has, who) => who === "A");
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["verify_failed", "merged"]);
    stop();
  }, 90_000);

  it("a server restart partway through a wait leaves the restart-capped merge recorded as interrupted, not slots_full", async () => {
    const c = await setup({ slots: 1, unprovenCap: 20, sweepLimits: { resumeRestartsAtOnce: 1 } });
    const a = await c.ticket("A");
    const b = await c.ticket("B");
    await c.db.insert(reviewRequests).values([
      { ticketId: a, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 120_000) },
      { ticketId: b, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 60_000) },
    ]);
    await approveInOrder(c, [a]);
    await c.approve(b);
    expect(await waitHold(c, b, "slots_full")).toBe(true);
    // A's queued check does not survive the restart, so A is a full restart; B waits in the queue with no check and is cap-held.
    await c.db.update(checkJobs).set({ state: "stuck", reason: "the server restarted", endedAt: new Date() }).where(and(eq(checkJobs.ticketId, a), eq(checkJobs.kind, "merge")));
    await c.restart();
    expect(await c.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 1, waiting: 1, capped: 1 });
    expect(await waitHold(c, b, "interrupted")).toBe(true);
    const hs = await holds(c, b);
    expect(hs.at(-1)).toMatchObject({ hold: "train", why: "interrupted" });
    expect(hs.some((h) => h.why === "slots_full")).toBe(true);
    expect(await newestSeatHold(c.db, b)).toMatchObject({ reason: "interrupted" });
    // Once A's restarted check passes and lands, the test has no live landing left behind.
    const stop = c.runJobs(() => false);
    expect(await c.outcome(a)).toBe("merged");
    stop();
  }, 90_000);
});
