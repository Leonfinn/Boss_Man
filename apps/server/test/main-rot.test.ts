// BOS-3567: main broke between merges on 4 Dec (a test with a fixed date expired at 14:00), main stayed green because only a check
// of its own tip at a merge could turn it red, and every branch was sent back for the same untouched test. Rules A, B and C of the
// 4 Dec cock-ups answer: two tickets failing the same untouched test re-run it on main's tip at the front of the line (A); a failed
// re-run sets main red with that file (B); while main is red, or the re-run is still to answer, a held quick check failing only on
// that file is main's fault: not sent back, and checked again at its old place once main is green (C). Real database throughout.
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { MainLogResult, RunnerCommand } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, companies, projects, tickets } from "../src/db/schema.js";
import { checkHoldService } from "../src/services/check-hold.js";
import { checkQueue } from "../src/services/check-queue.js";
import { failureRecorded, logFailureKey, noteCheckFailure } from "../src/services/check-failure-key.js";
import { CANT_RERUN_EXIT } from "../src/services/ci-flake.js";
import { failingTestFiles, isMainRerun, MAIN_RED_KIND, MAIN_RERUN_RESULT_KIND, mainRerunFiles } from "../src/services/main-rerun.js";
import { mainFaultFor, mainGainedFilesSince, redCovers } from "../src/services/main-rot.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const TIP = "e".repeat(40);
const TEST = "apps/server/test/stuck-ledger.test.ts";
/** The shape of the 4 Dec quick-check log: the failed step names the package, vitest names the file relative to it. */
const LOG = [
  "PASS  typecheck @boss-man/server",
  "FAIL  whole-repo tests (apps/server, 64 files) (exit 1)",
  "       FAIL  test/stuck-ledger.test.ts > set_ticket_state books the readback > a move to Blocked books one row",
  "      AssertionError: expected 'in_progress' to be 'blocked'",
  "check-quick: FAILED",
].join("\n");
const OTHER_LOG = LOG.replaceAll("stuck-ledger", "queue-sweeps");

async function setup() {
  const { db } = await shared;
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev", mainState: "green" }).returning();
  let n = 0;
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T${++n}`, number: n, systemState: "review", checkHoldAt: new Date(), diffFiles: [`apps/server/src/own-${n}.ts`], ...patch } as never).returning())[0]!;
  const landed = await ticket({ systemState: "done", checkHoldAt: null, mergeCommit: TIP, mergedAt: new Date(Date.now() - 3_600_000) });
  const failed = (ticketId: string, log = LOG, extra: Partial<typeof checkJobs.$inferInsert> = {}) =>
    db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId, kind: "pre_review", scope: "quick", commit: `${ticketId.slice(0, 8)}${"0".repeat(32)}`, tree: `tree-${Math.random()}`, state: "failed", exitCode: 1, logTail: log, endedAt: new Date(), command: "scripts/check-quick.sh", ...extra }).returning().then((r) => r[0]!);
  const woken: string[] = [];
  // Wired as app.ts wires it: the failure is recorded once per job (rule A runs there), then main's fault is judged.
  const hold = checkHoldService(db, {
    openReviews: async () => undefined,
    wake: async (_a, w) => void woken.push(w.ticketId),
    checkFailed: async (ticketId, job) => {
      const key = logFailureKey(job.logTail ?? "", job.id);
      const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
      if (!key || !t || (await failureRecorded(db, ticketId, job.id))) return;
      await noteCheckFailure(db, {}, t, { ...key, source: "pre_review", jobId: job.id, judge: false });
    },
    mainFault: async (ticketId, job) => {
      const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
      return mainFaultFor(db, t!, job);
    },
  });
  const reruns = async () => (await db.select().from(checkJobs).where(eq(checkJobs.projectId, p!.id))).filter(isMainRerun);
  const state = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!.systemState;
  const main = async () => (await db.select().from(projects).where(eq(projects.id, p!.id)))[0]!;
  const kinds = async (kind: string) => db.select().from(activity).where(and(eq(activity.companyId, co!.id), eq(activity.kind, kind)));
  /** The runner's answer for a re-run job. */
  const answer = async (jobId: string, exitCode: number, logTail: string, commit = TIP) => {
    await db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.id, jobId));
    return checkQueue(db).complete(jobId, { runnerId: null, commit, exitCode, logTail });
  };
  return { db, co: co!.id, project: p!.id, ticket, landed, failed, hold, woken, reruns, state, main, kinds, answer };
}

describe("the failing test files a check log names (repo paths)", () => {
  it("takes the package from the failed step's label, or from pnpm's folder line under the job's checkout", () => {
    expect(failingTestFiles(LOG)).toEqual([TEST]);
    const pnpm = ["FAIL  tests near @boss-man/server changes (exit 1)", " FAIL  test/a.test.ts > x", "/work/check-jobs/job-1/apps/server:", " ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL"].join("\n");
    expect(failingTestFiles(pnpm, "job-1")).toEqual(["apps/server/test/a.test.ts"]);
    // No package named: the path is kept as printed (it still matches by suffix).
    expect(failingTestFiles(pnpm)).toEqual(["test/a.test.ts"]);
    expect(failingTestFiles("FAIL  typecheck (exit 2)\nsrc/a.ts(3,1): error TS2304")).toEqual([]);
  });
});

describe("BOS-4520: main's new commits since a merge check started", () => {
  it("reads the files main gained after the check started, ignores older commits, and says unknown when it cannot tell", async () => {
    const now = Date.now();
    const since = new Date(now);
    const old = "1".repeat(40);
    const fresh = "2".repeat(40);
    const commits: MainLogResult["commits"] = [
      { sha: fresh, at: new Date(now + 60_000).toISOString(), subject: "new", message: "new", files: [TEST] },
      { sha: old, at: new Date(now - 3_600_000).toISOString(), subject: "old", message: "old" },
    ];
    const asks: Array<string[] | undefined> = [];
    const runs = (features: string[], reply?: () => Promise<MainLogResult>) => ({
      can: (_id: string, f: string) => features.includes(f),
      request: async <T,>(_id: string, build: (id: string) => RunnerCommand): Promise<T> => {
        const cmd = build("r1") as Extract<RunnerCommand, { type: "workspace.mainLog" }>;
        asks.push(cmd.filesFor);
        if (reply) return (await reply()) as T;
        const want = new Set(cmd.filesFor ?? []);
        return { commits: commits.map((c) => ({ ...c, ...(want.has(c.sha) ? { files: c.files ?? [] } : { files: undefined }) })) } as T;
      },
    });
    expect(await mainGainedFilesSince(runs([]), "runner", "project", "main", since)).toBeNull();
    expect(asks).toEqual([]);
    expect(await mainGainedFilesSince(runs(["main-log"]), "runner", "project", "main", since)).toEqual([TEST]);
    expect(asks).toEqual([undefined, [fresh]]);
    // No commit newer than the check start: a known empty list.
    expect(await mainGainedFilesSince(runs(["main-log"], async () => ({ commits: [commits[1]!] })), "runner", "project", "main", since)).toEqual([]);
    // A failed read, or more than 20 new commits, is unknown rather than "main touched nothing".
    expect(await mainGainedFilesSince(runs(["main-log"], async () => Promise.reject(new Error("gone"))), "runner", "project", "main", since)).toBeNull();
    const many = Array.from({ length: 21 }, (_, i) => ({ sha: String(i).padStart(40, "a"), at: new Date(now + 60_000).toISOString(), subject: "n", message: "n" }));
    expect(await mainGainedFilesSince(runs(["main-log"], async () => ({ commits: many })), "runner", "project", "main", since)).toBeNull();
  });
});

describe("rule A: a second ticket failing the same untouched test re-runs it on main's tip, at the front", () => {
  it("the first failure is sent back as before; the second queues ONE re-run of only that file on main, served first, and waits for it", async () => {
    const s = await setup();
    const a = await s.ticket();
    const b = await s.ticket();
    // Another ticket's ordinary quick check has waited longer: the re-run still starts before it.
    const c = await s.ticket({ systemState: "in_progress", checkHoldAt: null });
    await s.db.insert(checkJobs).values({ companyId: s.co, projectId: s.project, ticketId: c.id, kind: "pre_review", scope: "quick", commit: "c".repeat(40), tree: "tree-c", state: "queued", priority: 0, queuedAt: new Date(Date.now() - 600_000) });

    await s.failed(a.id);
    expect(await s.hold.settle(a.id)).toBe("bounced");
    expect(await s.reruns()).toHaveLength(0);

    await s.failed(b.id);
    expect(await s.hold.settle(b.id)).toBe("waiting");
    expect(await s.state(b.id)).toBe("review");
    expect(await s.state(a.id)).toBe("in_progress");
    const [rerun] = await s.reruns();
    expect(rerun).toMatchObject({ kind: "pre_review", scope: "quick", commit: TIP, ticketId: s.landed.id, requestedBy: null, state: "queued" });
    expect(mainRerunFiles(rerun!.command)).toEqual([TEST]);
    expect(rerun!.command).toContain("'apps/server/test/stuck-ledger.test.ts'");
    const order = (await checkQueue(s.db).status(s.co)).queued;
    expect(order[0]!.id).toBe(rerun!.id);

    // Settled again by the sweep: no second re-run, no second failure record.
    expect(await s.hold.settle(b.id)).toBe("waiting");
    expect(await s.reruns()).toHaveLength(1);
    expect((await s.kinds("check_failure_key")).filter((r) => r.ticketId === b.id)).toHaveLength(1);
  });

  it("no re-run when a branch changes the failing test, when the other failure is over an hour old, or when the files differ", async () => {
    let s = await setup();
    const own = await s.ticket({ diffFiles: [TEST] });
    const other = await s.ticket();
    await s.failed(own.id);
    await s.hold.settle(own.id);
    await s.failed(other.id);
    expect(await s.hold.settle(other.id)).toBe("bounced");
    expect(await s.reruns()).toHaveLength(0);

    s = await setup(); // each case in its own project: the failures above would count toward the next
    const old = await s.ticket();
    const t = (await s.db.select().from(tickets).where(eq(tickets.id, old.id)))[0]!;
    const key = logFailureKey(LOG)!;
    await noteCheckFailure(s.db, {}, t, { ...key, source: "pre_review", judge: false, at: new Date(Date.now() - 61 * 60_000) });
    const late = await s.ticket();
    await s.failed(late.id);
    expect(await s.hold.settle(late.id)).toBe("bounced");
    expect(await s.reruns()).toHaveLength(0);

    s = await setup();
    const first = await s.ticket();
    await s.failed(first.id);
    await s.hold.settle(first.id);
    const diff = await s.ticket();
    await s.failed(diff.id, OTHER_LOG);
    expect(await s.hold.settle(diff.id)).toBe("bounced");
    expect(await s.reruns()).toHaveLength(0);
  });
});

describe("rule B and C: the re-run's answer decides main; a red main's test is not the branch's fault", () => {
  it("a failed re-run sets main red with the file; the waiting ticket is held, not sent back; when main is green its check runs again at its old place", async () => {
    const s = await setup();
    const a = await s.ticket();
    const b = await s.ticket();
    await s.failed(a.id);
    await s.hold.settle(a.id);
    const jobB = await s.failed(b.id);
    await s.hold.settle(b.id);
    const [rerun] = await s.reruns();

    await s.answer(rerun!.id, 1, "boss-man re-run: apps/server/test/stuck-ledger.test.ts (in /apps/server/)\n FAIL  test/stuck-ledger.test.ts > books one row\nAssertionError: expected 'in_progress' to be 'blocked'");
    expect(await s.main()).toMatchObject({ mainState: "red", mainStateCommit: TIP });
    const [red] = await s.kinds(MAIN_RED_KIND);
    expect(red!.detail).toMatchObject({ projectId: s.project, files: [TEST], source: "main_rerun" });

    // Main is red on that file: main's fault. The ticket stays in Being checked, recorded once.
    expect(await s.hold.settle(b.id)).toBe("waiting");
    expect(await s.hold.settle(b.id)).toBe("waiting");
    expect(await s.state(b.id)).toBe("review");
    expect((await s.kinds("check_main_fault")).filter((r) => (r.detail as { why: string }).why === "red")).toHaveLength(1);
    // A ticket failing on main's file AND one of its own is its own failure.
    const both = await s.ticket();
    await s.failed(both.id, `${LOG}\n       FAIL  test/own.test.ts > breaks`);
    expect(await s.hold.settle(both.id)).toBe("bounced");

    // Main is fixed (a merge sets it green): the quick check runs again, at the failed one's place in line.
    await checkQueue(s.db).setMainState(s.project, "green", "f".repeat(40));
    expect(await s.hold.settle(b.id)).toBe("waiting");
    const live = (await s.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, b.id), eq(checkJobs.state, "queued"))))[0]!;
    expect(live).toMatchObject({ commit: jobB.commit, tree: jobB.tree, command: jobB.command, requestedBy: null });
    expect(live.queuedAt.getTime()).toBe(jobB.queuedAt.getTime());
    // It passes: the reviews open as for any held ticket.
    await s.db.update(checkJobs).set({ state: "passed", endedAt: new Date(Date.now() + 1000) }).where(eq(checkJobs.id, live.id));
    expect(await s.hold.settle(b.id)).toBe("released");
  });

  it("a passed re-run leaves main green, says why, and the waiting ticket goes back as its own failure", async () => {
    const s = await setup();
    const a = await s.ticket();
    const b = await s.ticket();
    await s.failed(a.id);
    await s.hold.settle(a.id);
    await s.failed(b.id);
    await s.hold.settle(b.id);
    const [rerun] = await s.reruns();
    await s.answer(rerun!.id, 0, "boss-man re-run: passed");
    expect((await s.main()).mainState).toBe("green");
    const [why] = await s.kinds(MAIN_RERUN_RESULT_KIND);
    expect(why!.summary).toContain("passed a re-run");
    expect(await s.hold.settle(b.id)).toBe("bounced");
    // A third ticket failing the same file within the hour asks for no second re-run of it on the same main.
    const c = await s.ticket();
    await s.failed(c.id);
    expect(await s.hold.settle(c.id)).toBe("bounced");
    expect(await s.reruns()).toHaveLength(1);
  });

  it("a re-run that can't tell, or of a commit main has moved past, never sets main red", async () => {
    const s = await setup();
    const a = await s.ticket();
    const b = await s.ticket();
    await s.failed(a.id);
    await s.hold.settle(a.id);
    await s.failed(b.id);
    await s.hold.settle(b.id);
    const [rerun] = await s.reruns();
    await s.answer(rerun!.id, CANT_RERUN_EXIT, "boss-man re-run: no vitest for apps/server/test/stuck-ledger.test.ts");
    expect((await s.main()).mainState).toBe("green");

    const second = await s.ticket();
    const third = await s.ticket();
    // A newer merge lands: main's tip moves past the commit the next re-run checks.
    await s.db.update(checkJobs).set({ endedAt: new Date(Date.now() - 2 * 3_600_000) }).where(eq(checkJobs.id, rerun!.id));
    await s.failed(second.id);
    await s.hold.settle(second.id);
    await s.failed(third.id);
    await s.hold.settle(third.id);
    const next = (await s.reruns()).find((j) => j.id !== rerun!.id)!;
    await s.ticket({ systemState: "done", checkHoldAt: null, mergeCommit: "9".repeat(40), mergedAt: new Date() });
    await s.answer(next.id, 1, " FAIL  test/stuck-ledger.test.ts > books one row");
    expect((await s.main()).mainState).toBe("green");
    expect((await s.kinds(MAIN_RERUN_RESULT_KIND)).map((r) => (r.detail as { verdict: string }).verdict).sort()).toEqual(["moved", "unclear"]);
  });

  it("at the merge gate: a red main covers a failure only on its own files that the branch doesn't change (redCovers)", async () => {
    const s = await setup();
    await checkQueue(s.db).setMainState(s.project, "red", TIP);
    await s.db.insert(activity).values({ companyId: s.co, ticketId: s.landed.id, kind: MAIN_RED_KIND, summary: "red", detail: { projectId: s.project, files: [TEST] } });
    const t = await s.ticket();
    expect(await redCovers(s.db, t, ["test/stuck-ledger.test.ts"])).toBe(true);
    expect(await redCovers(s.db, t, ["test/stuck-ledger.test.ts", "test/own.test.ts"])).toBe(false);
    expect(await redCovers(s.db, t, [])).toBe(false);
    const touches = await s.ticket({ diffFiles: [TEST] });
    expect(await redCovers(s.db, touches, [TEST])).toBe(false);
    await checkQueue(s.db).setMainState(s.project, "green", TIP);
    expect(await redCovers(s.db, t, [TEST])).toBe(false);
  });
});
