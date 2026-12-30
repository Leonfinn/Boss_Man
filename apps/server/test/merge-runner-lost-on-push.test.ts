// BOS-4360: the runner goes away just as the head of the merge queue pushes its checked merge (17 Dec 04:49 UTC, a setting-change
// recreate 3 s after a full check passed). The head now waits for the runner in its place and pushes the same merge again. These
// tests hold the runner away until the test lets it back, so each thing that can change during that wait is tried: a hold, the
// ticket leaving review, a newer attempt, a fix for a red main, a second loss, a runner that stays away, a push that did reach
// main, and a server restart. Rules touched, each with its test here or named: BOS-1604 (a push whose answer was lost),
// BOS-3192 (retry in place, the place kept), BOS-3888 / BOS-3925 (a hold just before the push), BOS-3983 (a fix for a red main
// goes first), BOS-4336 (one attempt per place), BOS-1645 / BOS-2058 / BOS-2479 (what a runner swap waits for:
// missed-merges.test.ts, landing-wait-pushing.test.ts, pass-to-push-replay.test.ts).
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";

vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "15";
  process.env.BOSSMAN_MERGE_RETARGET_MS = "15";
  // How long the head waits for its runner: only the "stays away" test runs it out; the others let the runner back well before.
  process.env.BOSSMAN_RUNNER_BACK_MS = "10000";
});
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { createLeader } from "../src/leader.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { activity, checkJobs, projects, reviewRequests, settings, tickets } from "../src/db/schema.js";
import { resetTrains, trainFor } from "../src/services/merge-train.js";
import { setInfraRetryBase } from "../src/services/review.js";
import { createHold } from "../src/services/review-holds.js";

const T = 60_000;
const hex = (n: number) => n.toString(16).padStart(40, "0");
const HEAD = "b".repeat(40);
const DIFF: WorkspaceDiff = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/src/a.ts b/src/a.ts", truncated: false };

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let ending: Array<() => Promise<unknown> | void> = [];
beforeAll(async () => {
  shared = await sharedDatabase();
  setInfraRetryBase(1); // land()'s own retry after a lost runner, 30 s in the product
});
afterEach(async () => {
  const all = ending;
  ending = [];
  for (const end of all) await end();
});
afterAll(async () => {
  setInfraRetryBase(30_000);
  await shared.close();
});

/** A model of the repo: a commit holds a set of tickets, its tree is that set. It outlives a server restart, as the repo does. */
function fakeGit() {
  let n = 1;
  const commits = new Map<string, { base: string | null; has: string[] }>();
  const add = (base: string | null, has: string[]) => {
    const c = hex(n++);
    commits.set(c, { base, has });
    return c;
  };
  const treeOf = (has: string[]) => `tree:${[...has].sort().join(",")}`;
  const g = {
    main: add(null, []),
    pushes: [] as string[],
    has: (c: string) => commits.get(c)?.has ?? [],
    /** The commit of main that brought this ticket in, as the runner's landedOn() answers. */
    landedAs(who: string): string | null {
      let at: string | null = g.main;
      let found: string | null = null;
      while (at && g.has(at).includes(who)) ((found = at), (at = commits.get(at)!.base));
      return found;
    },
    prepare(who: string, base?: string) {
      const on = base ?? g.main;
      if (g.has(on).includes(who)) return { status: "already_merged", commit: on };
      const has = [...g.has(on), who];
      return { status: "prepared", commit: add(on, has), tree: treeOf(has), targetSha: on, branchSha: HEAD };
    },
    finish(who: string, commit: string, tree: string, expectBase?: string) {
      if (expectBase && g.main !== expectBase) return { status: "main_moved" };
      if (treeOf([...new Set([...g.has(g.main), who])]) !== tree) return { status: "main_moved" };
      g.pushes.push(who);
      g.main = commit;
      return { status: "merged", commit };
    },
    /** Someone else's work reaches main. */
    outside(name: string) {
      g.main = add(g.main, [...g.has(g.main), name]);
    },
    /** A carried push lands `who` on top of the current main as a brand-new commit (not the prepared one). */
    carry(who: string) {
      const has = [...new Set([...g.has(g.main), who])];
      const commit = add(g.main, has);
      g.pushes.push(who);
      g.main = commit;
      return commit;
    },
  };
  return g;
}

async function until(what: () => Promise<boolean> | boolean, name: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${name}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup(o: { slots?: number; mergeTrain?: boolean; carry?: boolean } = {}) {
  await shared.reset();
  resetTrains();
  const { db } = shared;
  const git = fakeGit();
  const names = new Map<string, string>(); // ticket id -> A, B, C
  /** What the runner was asked for each merge, in order. */
  const seen: Array<{ who: string; phase: string }> = [];
  /** How many of this ticket's next pushes find the runner gone; `after` = true (same commit landed) or "carried" (carried commit landed on newer main). */
  const lose = new Map<string, { times: number; after?: boolean | "carried" }>();
  /** Tickets whose branch head was moved onto main while the runner was away (no work on the branch). */
  const resetToMain = new Set<string>();
  let runnerId = "";
  /** A server on this database, with the runner connected. `stop` is what a restart does to it. */
  const server = async () => {
    const lead = { on: true };
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", leader: { ...createLeader(), isLeader: () => lead.on } });
    let cut: (() => void) | null = null;
    const send = (c: RunnerCommand): boolean => {
      const requestId = (c as { requestId: string }).requestId;
      const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId, ok: true, data }));
      if (c.type === "workspace.diff") {
        const who = names.get((c as { ticketId: string }).ticketId)!;
        if (resetToMain.has(who)) {
          reply({ ...DIFF, head: git.main, commits: [], files: [], diff: "", mergedInto: { commit: git.main, files: [] } });
        } else {
          const landed = git.landedAs(who);
          reply(landed ? { ...DIFF, commits: [], files: [], diff: "", mergedInto: { commit: landed, files: ["src/a.ts"] } } : DIFF);
        }
      }
      if (c.type === "workspace.carried") reply({ carried: [] });
      if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
      if (c.type === "workspace.merge") {
        const x = c as unknown as { ticketId: string; phase: string; commit: string; tree: string; base?: string; expectBase?: string };
        const who = names.get(x.ticketId)!;
        seen.push({ who, phase: x.phase });
        const l = x.phase === "finish" ? lose.get(who) : undefined;
        if (l && l.times > 0) {
          l.times--;
          if (l.after === true) git.finish(who, x.commit, x.tree, x.expectBase);
          else if (l.after === "carried") {
            git.outside("Other");
            git.carry(who);
          }
          queueMicrotask(() => (cut?.(), (cut = null))); // the socket closes; nothing answers
          return true;
        }
        reply(x.phase === "prepare" ? git.prepare(who, x.base) : git.finish(who, x.commit, x.tree, x.expectBase));
      }
      return true;
    };
    const features = ["carried-check", "check-jobs", "merge-base", "merge-pin", ...(o.carry ? ["merge-carry"] : [])];
    const back = () => void (cut = built.runners.connect(runnerId, send, features));
    let up = true;
    const stop = async () => {
      if (!up) return;
      up = false;
      lead.on = false; // a landing still going in the old process ends by itself (DR-026)
      cut?.();
      await built.app.close();
    };
    ending.push(stop);
    return { built, back, stop, away: () => !built.runners.isConnected(runnerId) };
  };
  let live = await server();
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => live.built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/customer-app.git", verifyCommand: "pnpm test" });
  runnerId = ((await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string }).runnerId;
  live.back();
  const slots = o.slots ?? 3;
  await db.insert(settings).values([
    { key: "check_queue_mode", value: "server" },
    { key: "check_slots", value: slots },
    { key: "merge_train_unproven_cap", value: 20 },
    { key: "merge_train", value: o.mergeTrain ?? true },
  ]);

  const ticket = async (name: string, opts?: { head?: string }) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Ticket ${name}`, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    const [review] = await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: worker.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(), ...(opts?.head ? { head: opts.head } : {}) }).returning();
    names.set(t.id, name);
    reviews.set(t.id, review!.id);
    return t.id;
  };
  const reviews = new Map<string, string>();
  const approve = async (id: string) => expect((await req("POST", `/api/tickets/${id}/review`, { verdict: "approved" })).statusCode).toBe(202);
  const jobs = async (id: string) => db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, id), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt));
  const queued = (id: string) => until(async () => (await jobs(id)).length > 0, `${names.get(id)}'s merge check`);
  const count = (who: string, phase: string) => seen.filter((s) => s.who === who && s.phase === phase).length;
  /** Plays the check runner: every queued merge check passes, once `ready` says so. Counts how often each ticket was checked. */
  const checks = new Map<string, number>();
  const passChecks = (ready: () => boolean = () => true) => {
    let on = true;
    const loop = (async () => {
      while (on) {
        if (ready())
          for (const j of await db.select().from(checkJobs).where(and(inArray(checkJobs.state, ["queued", "running"]), eq(checkJobs.kind, "merge")))) {
            const done = await db.update(checkJobs).set({ state: "passed", exitCode: 0, logTail: "ok", startedAt: new Date(), endedAt: new Date() }).where(and(eq(checkJobs.id, j.id), inArray(checkJobs.state, ["queued", "running"]))).returning();
            if (done.length) checks.set(names.get(j.ticketId!)!, (checks.get(names.get(j.ticketId!)!) ?? 0) + 1);
          }
        // test-lines-ok: the stand-in check runner's own poll for queued checks, until the test ends; nothing waits on its length
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
    ending.unshift(async () => ((on = false), loop));
  };
  const outcome = async (id: string) => {
    let out: string | undefined;
    await until(async () => {
      const { landing } = (await req("GET", `/api/tickets/${id}/landing`)).json() as { landing?: { state: string; outcome: string } };
      if (landing?.state === "finished") out = landing.outcome;
      return !!out;
    }, `${names.get(id)}'s merge to end`, 40_000);
    return out;
  };
  const events = async (id: string, event: string) => (await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_line")))).map((r) => r.detail as Record<string, unknown>).filter((d) => d.event === event);
  const said = async (id: string) => (await db.select({ summary: activity.summary }).from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_check_lock_wait")))).map((r) => r.summary ?? "");
  /** The runner went away under this ticket's nth push, and the head is waiting for it in its place. */
  const waiting = async (id: string) => {
    await until(async () => live.away() && (await said(id)).some((s) => /pushed again once the runner is back/.test(s)), `${names.get(id)} to wait for the runner`);
  };
  const state = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const approvals = async (id: string) => (await db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, id))).map((r) => r.status);
  return {
    db, git, seen, lose, resetToMain, ticket, approve, queued, jobs, count, checks, passChecks, outcome, events, said, waiting, state, approvals, reviews, names, slots, projectId: project.id,
    train: () => trainFor(project.id, slots).train,
    back: () => live.back(),
    away: () => live.away(),
    /** The server process goes and a new one starts on the same database, with nothing kept in memory; the runner is back. */
    restart: async () => {
      await live.stop();
      resetTrains();
      live = await server();
      live.back();
      return live.built.sweeps.resumeMergesOnPromotion(new Date());
    },
    workerId: worker.id,
  };
}

/** A and B approved, both checked, and the runner lost under A's push: A is waiting for it. */
async function lostUnderPush(o: { slots?: number; times?: number; after?: boolean } = {}) {
  const c = await setup(o);
  const [a, b] = [await c.ticket("A"), await c.ticket("B")];
  c.lose.set("A", { times: o.times ?? 1, after: o.after });
  await c.approve(a);
  await c.queued(a);
  await c.approve(b);
  if (c.slots > 1) await c.queued(b);
  else await until(async () => (await c.events(b, "attempt")).length === 1, "B's attempt"); // one place: B waits for it
  c.passChecks();
  await c.waiting(a);
  expect(c.git.pushes).toEqual([]);
  return { ...c, a, b };
}
/** What the runner was asked for A from its first push on. */
const fromFirstPush = (seen: Array<{ who: string; phase: string }>) => {
  const mine = seen.filter((s) => s.who === "A").map((s) => s.phase);
  return mine.slice(mine.indexOf("finish"));
};

describe("the runner goes away as the head pushes its checked merge (BOS-4360)", () => {
  for (const slots of [1, 3, 5]) {
    it(`the head keeps its place and pushes the same merge once the runner is back; nothing is checked twice (${slots} check slot${slots > 1 ? "s" : ""})`, async () => {
      const c = await lostUnderPush({ slots });
      c.back();
      expect([await c.outcome(c.a), await c.outcome(c.b)]).toEqual(["merged", "merged"]);
      expect(c.git.pushes).toEqual(["A", "B"]);
      // Two pushes asked for and nothing in between: A was not prepared again.
      expect(fromFirstPush(c.seen)).toEqual(["finish", "finish"]);
      expect([c.checks.get("A"), c.checks.get("B")]).toEqual([1, 1]);
      expect(await c.events(c.b, "restacked")).toEqual([]);
      expect(await c.events(c.a, "attempt_failed")).toEqual([]);
    }, T);
  }

  it("a head that prepared again while its check waited in the queue (a slow machine) still pushes the same merge twice and nothing else", async () => {
    // The pre-review check's squeeze run failed the first version of this test on exactly that: it expected one prepare, but
    // the head looks at main again while its check is still queued (BOS-1344), here every 15 ms. Forced here, not left to timing.
    const c = await setup();
    const a = await c.ticket("A");
    c.lose.set("A", { times: 1 });
    await c.approve(a);
    c.passChecks(() => c.count("A", "prepare") >= 2);
    await c.waiting(a);
    c.back();
    expect(await c.outcome(a)).toBe("merged");
    expect(fromFirstPush(c.seen)).toEqual(["finish", "finish"]);
    expect(c.checks.get("A")).toBe(1);
    expect(await c.events(a, "restacked")).toEqual([]);
  }, T);

  it("a hold placed while the runner is away stops the push, keeps the approval, and lets the one behind go on (BOS-3888, BOS-3925)", async () => {
    const c = await lostUnderPush();
    const blocker = await c.ticket("Prerequisite");
    await createHold(c.db, { ticketId: c.a, reviewRequestId: c.reviews.get(c.a)!, reviewerAgentId: c.workerId, reason: "Wait for the prerequisite", releaseAt: null, waits: [{ ticketId: blocker }] });
    c.back();
    expect(await c.outcome(c.a)).toBe("held");
    expect(await c.outcome(c.b)).toBe("merged");
    expect(c.git.pushes).toEqual(["B"]);
    expect(c.count("A", "finish")).toBe(1); // only the push the runner never ran
    expect(await c.events(c.a, "hold_started")).toEqual([expect.objectContaining({ hold: "review_hold" })]);
    expect(await c.state(c.a)).toMatchObject({ systemState: "review", mergeCommit: null });
    expect(await c.approvals(c.a)).not.toContain("changes_requested");
  }, T);

  it("a ticket sent back while the runner is away is not pushed, even before the runner returns", async () => {
    const c = await lostUnderPush();
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, c.a));
    expect(await c.outcome(c.a)).not.toBe("merged");
    expect(c.away()).toBe(true); // it stopped waiting; it did not need the runner to say so
    c.back();
    expect(await c.outcome(c.b)).toBe("merged");
    expect(c.git.pushes).toEqual(["B"]);
    expect(c.count("A", "finish")).toBe(1);
  }, T);

  it("a newer attempt that takes the place meanwhile keeps it: the waiting one pushes nothing (BOS-4336)", async () => {
    const c = await lostUnderPush();
    c.train().join(c.a, { priority: 1, place: 1, attempt: "newer" });
    expect(c.train().seated(c.a)).toBe(true); // a newer landing replaces the old attempt's place (leaving B as head)
    c.back();
    expect(await c.outcome(c.a)).not.toBe("merged");
    expect(c.train().attemptOf(c.a)).toBe("newer");
    expect(c.count("A", "finish")).toBe(1);
    expect(c.git.pushes).not.toContain("A"); // B is now head and may already have pushed on a busy machine
    c.train().leave(c.a, "newer");
    expect(await c.outcome(c.b)).toBe("merged");
    expect(c.git.pushes).toEqual(["B"]);
  }, T);

  it("a fix for a red main that takes the front meanwhile goes first: the old merge is not pushed, it is built and checked again on the fix (BOS-3983)", async () => {
    const c = await lostUnderPush();
    const fix = "00000000-0000-4000-8000-00000000f1f1"; // the fix's own landing is played by hand: only its place matters here
    c.train().join(fix, { priority: 0, place: 0, fixesMain: true, attempt: "fix" });
    c.back();
    await until(async () => (await c.events(c.a, "restacked")).length > 0, "A to go back behind the fix");
    expect((await c.events(c.a, "restacked"))[0]).toMatchObject({ why: "fix_first" });
    expect(c.count("A", "finish")).toBe(1);
    expect(c.git.pushes).toEqual([]);
    c.git.outside("Fix"); // the fix lands
    c.train().leave(fix, "fix");
    expect([await c.outcome(c.a), await c.outcome(c.b)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes).toEqual(["A", "B"]);
    expect(c.git.has(c.git.main).sort()).toEqual(["A", "B", "Fix"]);
    expect(c.checks.get("A")).toBe(2); // a new tree, so a new check
  }, T);

  it("lost a second time: the attempt ends as before, and the retry reuses the pass on the same code (criterion 3)", async () => {
    const c = await setup();
    const a = await c.ticket("A");
    c.lose.set("A", { times: 2 });
    await c.approve(a);
    c.passChecks();
    await c.waiting(a);
    c.back();
    await until(() => c.count("A", "finish") === 2 && c.away(), "the second loss");
    c.back();
    expect(await c.outcome(a)).toBe("merged");
    expect(await c.events(a, "attempt_failed")).toEqual([expect.objectContaining({ reason: "restart" })]);
    expect(c.git.pushes).toEqual(["A"]);
    expect(c.checks.get("A")).toBe(1);
    expect(await c.jobs(a)).toHaveLength(1);
  }, T);

  it("a runner that stays away: the place is given up after the limit, so nobody waits behind it, and all land once it is back", async () => {
    const c = await lostUnderPush();
    await until(async () => (await c.events(c.a, "attempt_failed")).length > 0, "A to give up its place");
    expect(await c.events(c.a, "attempt_failed")).toEqual([expect.objectContaining({ reason: "restart" })]);
    expect(c.git.pushes).toEqual([]);
    c.back();
    expect([await c.outcome(c.a), await c.outcome(c.b)]).toEqual(["merged", "merged"]);
    expect([...c.git.pushes].sort()).toEqual(["A", "B"]);
  }, T);

  it("a push that did reach main before the runner went: recorded as merged, never pushed twice (BOS-1604)", async () => {
    const c = await setup();
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    c.lose.set("A", { times: 1, after: true });
    await c.approve(a);
    await c.queued(a);
    await c.approve(b);
    await c.queued(b);
    c.passChecks();
    await c.waiting(a);
    expect(c.git.pushes).toEqual(["A"]);
    c.back();
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes).toEqual(["A", "B"]);
    expect(c.checks.get("A")).toBe(1);
    // Nothing is prepared or pushed again for A, B's stacked merge stands, and A is recorded with the commit that landed.
    expect(fromFirstPush(c.seen)).toEqual(["finish"]);
    expect(await c.events(b, "restacked")).toEqual([]);
    expect(c.checks.get("B")).toBe(1);
    expect((await c.state(a)).mergeCommit).toBe(c.git.landedAs("A"));
  }, T);

  it("a server restart while the head waits: the new server takes the merge up again and reuses the pass (BOS-1289)", async () => {
    const c = await lostUnderPush();
    expect(await c.restart()).toMatchObject({ started: 2 });
    expect([await c.outcome(c.a), await c.outcome(c.b)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes).toEqual(["A", "B"]);
    expect([c.checks.get("A"), c.checks.get("B")]).toEqual([1, 1]);
    expect(await c.jobs(c.a)).toHaveLength(1);
  }, T);
});

describe("with the merge queue switched off, the runner goes away during the push (BOS-4596)", () => {
  it("lands once the runner is back, without a second check, when main has not moved", async () => {
    const c = await setup({ mergeTrain: false });
    const a = await c.ticket("A");
    c.lose.set("A", { times: 1 });
    await c.approve(a);
    c.passChecks();
    await c.waiting(a);
    expect(c.git.pushes).toEqual([]);
    c.back();
    expect(await c.outcome(a)).toBe("merged");
    expect(c.git.pushes).toEqual(["A"]);
    // Two pushes asked for and nothing in between: A was not prepared or checked again.
    expect(fromFirstPush(c.seen)).toEqual(["finish", "finish"]);
    expect(c.checks.get("A")).toBe(1);
    expect(await c.events(a, "attempt_failed")).toEqual([]);
  }, T);

  it("a hold placed while the runner is away stops the push and keeps the approval", async () => {
    const c = await setup({ mergeTrain: false });
    const a = await c.ticket("A");
    const blocker = await c.ticket("Prerequisite");
    c.lose.set("A", { times: 1 });
    await c.approve(a);
    c.passChecks();
    await c.waiting(a);
    await createHold(c.db, { ticketId: a, reviewRequestId: c.reviews.get(a)!, reviewerAgentId: c.workerId, reason: "Wait for the prerequisite", releaseAt: null, waits: [{ ticketId: blocker }] });
    c.back();
    expect(await c.outcome(a)).toBe("held");
    expect(c.git.pushes).toEqual([]);
    expect(c.count("A", "finish")).toBe(1); // only the push the runner never ran
    expect(await c.events(a, "hold_started")).toEqual([expect.objectContaining({ hold: "review_hold" })]);
    expect(await c.state(a)).toMatchObject({ systemState: "review", mergeCommit: null });
    expect(await c.approvals(a)).not.toContain("changes_requested");
  }, T);

  it("when main moves while the runner is away, the retry sees main_moved and checks the rebuilt merge", async () => {
    const c = await setup({ mergeTrain: false });
    const a = await c.ticket("A");
    c.lose.set("A", { times: 1 });
    await c.approve(a);
    c.passChecks();
    await c.waiting(a);
    c.git.outside("Other");
    c.back();
    expect(await c.outcome(a)).toBe("merged");
    expect(c.git.pushes).toEqual(["A"]);
    expect(c.git.has(c.git.main).sort()).toEqual(["A", "Other"]);
    expect(c.checks.get("A")).toBe(2); // main moved, so a new tree and a second check
    expect(await c.events(a, "attempt_failed")).toEqual([]);
  }, T);

  it("a push that did reach main before the runner went is recorded as merged and never pushed twice", async () => {
    const c = await setup({ mergeTrain: false });
    const a = await c.ticket("A");
    c.lose.set("A", { times: 1, after: true });
    await c.approve(a);
    c.passChecks();
    await c.waiting(a);
    expect(c.git.pushes).toEqual(["A"]);
    c.back();
    expect(await c.outcome(a)).toBe("merged");
    expect(c.git.pushes).toEqual(["A"]);
    expect(fromFirstPush(c.seen)).toEqual(["finish"]);
    expect(c.checks.get("A")).toBe(1);
    expect((await c.state(a)).mergeCommit).toBe(c.git.landedAs("A"));
  }, T);

  it("a ticket sent back while the runner is away is not pushed, even before the runner returns", async () => {
    const c = await setup({ mergeTrain: false });
    const a = await c.ticket("A");
    c.lose.set("A", { times: 1 });
    await c.approve(a);
    c.passChecks();
    await c.waiting(a);
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a));
    expect(await c.outcome(a)).not.toBe("merged");
    expect(c.away()).toBe(true); // stopped waiting without needing the runner back
    expect(c.git.pushes).toEqual([]);
    expect(c.count("A", "finish")).toBe(1);
  }, T);

  it("a server restart while waiting for the runner: the new server takes the merge up again and reuses the pass (BOS-1289)", async () => {
    const c = await setup({ mergeTrain: false });
    const a = await c.ticket("A");
    c.lose.set("A", { times: 1 });
    await c.approve(a);
    c.passChecks();
    await c.waiting(a);
    expect(c.git.pushes).toEqual([]);
    expect(await c.restart()).toMatchObject({ started: 1 });
    expect(await c.outcome(a)).toBe("merged");
    expect(c.git.pushes).toEqual(["A"]);
    expect(c.checks.get("A")).toBe(1);
    expect(await c.jobs(a)).toHaveLength(1);
  }, T);

  it("a carried push whose answer was lost leaves a red main red and does not record the carried commit as checked", async () => {
    const c = await setup({ mergeTrain: false, carry: true });
    const a = await c.ticket("A", { head: HEAD });
    c.lose.set("A", { times: 1, after: "carried" });
    await c.approve(a);
    c.passChecks();
    await c.waiting(a);
    const carriedCommit = c.git.main;
    expect(c.git.pushes).toEqual(["A"]);
    await c.db.update(projects).set({ mainState: "red", mainStateCommit: carriedCommit }).where(eq(projects.id, c.projectId));
    c.back();
    expect(await c.outcome(a)).toBe("merged");
    expect(c.git.pushes).toEqual(["A"]);
    expect(c.checks.get("A")).toBe(1);
    const row = await c.state(a);
    expect(row.mergeCommit).toBe(carriedCommit);
    expect(row.checkedCommit).not.toBe(carriedCommit);
    const [proj] = await c.db.select({ mainState: projects.mainState }).from(projects).where(eq(projects.id, c.projectId));
    expect(proj?.mainState).toBe("red");
  }, T);

  it("a branch head moved onto main while the runner is away is not recorded as merged", async () => {
    const c = await setup({ mergeTrain: false, carry: true });
    const a = await c.ticket("A", { head: HEAD });
    c.lose.set("A", { times: 1 });
    await c.approve(a);
    c.passChecks();
    await c.waiting(a);
    c.resetToMain.add("A");
    c.back();
    expect(await c.outcome(a)).not.toBe("merged");
    expect(c.git.pushes).toEqual([]);
    const row = await c.state(a);
    expect(row.systemState).not.toBe("done");
    expect(row.mergeCommit).toBeNull();
  }, T);
});
