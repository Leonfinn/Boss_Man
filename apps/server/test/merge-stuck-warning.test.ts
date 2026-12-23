// BOS-4671: "Merges are stuck" is for a real problem only. A slow queue whose checks still write output is not one.
// The clock is injected, so every time below is worked out from START.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkJobs, checkWorkers, decisions, projects, reviewRequests, tickets } from "../src/db/schema.js";
import { lineOf, mergeJamService } from "../src/services/merge-jam.js";
import { mergeLineHealth, type HealthInput } from "../src/services/merge-line-health.js";
import { mergeQueueService, runningCheckJobs, type MergeQueueView } from "../src/services/merge-queue.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const MIN = 60_000;
const START = Date.now() - 4 * 3_600_000;
const at = (min: number) => new Date(START + min * MIN);

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "sam", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const post = (url: string, payload: object) => built.app.inject({ method: "POST", url, headers: { cookie }, payload });
  const { company } = (await post("/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await post(`/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  return { ...built, db, close, post, company, project };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

async function ticket(c: Ctx, title: string, set: Partial<typeof tickets.$inferInsert>) {
  const t = (await c.post(`/api/projects/${c.project.id}/tickets`, { title })).json() as { id: string };
  await c.db.update(tickets).set(set).where(eq(tickets.id, t.id));
  return t.id;
}

async function approved(c: Ctx, title: string, sinceMin: number) {
  const id = await ticket(c, title, { systemState: "review", lastActivityAt: at(sinceMin), stateChangedAt: at(sinceMin) });
  await c.db.insert(reviewRequests).values({ ticketId: id, kind: "code", round: 1, status: "approved" });
  return id;
}

type Job = { state: string; startMin: number; endMin?: number; outputMin?: number; ranFull?: boolean; workerId?: string };
async function job(c: Ctx, ticketId: string, j: Job) {
  const sha = randomBytes(20).toString("hex");
  const [row] = await c.db
    .insert(checkJobs)
    .values({ companyId: c.company.id, projectId: c.project.id, ticketId, kind: "merge", scope: "full", commit: sha, tree: sha, state: j.state, startedAt: at(j.startMin), endedAt: j.endMin === undefined ? null : at(j.endMin), lastOutputAt: j.outputMin === undefined ? null : at(j.outputMin), ranFull: j.ranFull ?? true, workerId: j.workerId ?? null })
    .returning({ id: checkJobs.id });
  return row!.id;
}

/** Passed merge checks of the last days, each this many minutes long. */
async function records(c: Ctx, minutes: number[], ranFull = true, workerId?: string) {
  const id = await ticket(c, "Earlier work", { systemState: "done" });
  for (const [i, m] of minutes.entries()) await job(c, id, { state: "passed", startMin: -1000 - i * 200 - m, endMin: -1000 - i * 200, ranFull, workerId });
}

const landed = (c: Ctx, min: number) => ticket(c, "Landed", { systemState: "done", mergeCommit: "a".repeat(40), stateChangedAt: at(min) });

type Deps = Partial<Parameters<typeof mergeQueueService>[1]>;
function viewAt(c: Ctx, nowMin: number, deps: Deps = {}) {
  const slots = 5;
  return mergeQueueService(c.db, {
    runningMerges: () => [],
    runningChecks: (id) => runningCheckJobs(c.db, id),
    limit: async () => slots,
    queueStatus: async () => ({ mode: "server", slots, running: slots, waiting: 0 }),
    runnerConnected: async () => true,
    queueDetail: async () => ({ slots, busy: Array.from({ length: slots }, (_, i) => ({ ref: `APP-${i + 1}`, title: "t", kind: "merge check" })), mainRed: false, fixRef: null }),
    now: () => at(nowMin),
    ...deps,
  }).get(c.company.id);
}

async function notified(c: Ctx, view: MergeQueueView, nowMin: number) {
  const sent: Array<{ level: string; title: string; body: string }> = [];
  await mergeJamService(c.db, { view: async () => view, notify: async (n) => (sent.push(n), { id: `n${sent.length}`, level: n.level }), now: () => at(nowMin) }).run();
  return sent;
}

/** The badge, the notifier's verdict and the running rows must all follow `line`. */
function expectAgreement(view: MergeQueueView, nowMin: number) {
  expect(view.stuckCount).toBe(view.line.state === "stuck" ? 1 : 0);
  expect(lineOf(view, at(nowMin))).toBe(view.line);
}

describe("23 Dec 2026, 09:48 to 11:02: five full checks running together is slow, not stuck (BOS-4671)", () => {
  it("shows no stuck banner, badge, row or notification at any point", async () => {
    const c = (ctx = await setup());
    await records(c, [44, 61, 75, 80, 83]);
    await landed(c, -25);
    const jobs: string[] = [];
    for (let i = 0; i < 5; i++) jobs.push(await job(c, await approved(c, `Checking ${i}`, -70), { state: "running", startMin: 0, outputMin: 0 }));
    for (let i = 0; i < 21; i++) await approved(c, `Behind ${i}`, -30 - i * 4);
    for (const nowMin of [1, 20, 35, 47, 61, 74]) {
      for (const id of jobs) await c.db.update(checkJobs).set({ lastOutputAt: at(nowMin - 1) }).where(eq(checkJobs.id, id));
      const view = await viewAt(c, nowMin);
      expect(view.running).toHaveLength(5);
      expect(view.waiting).toHaveLength(21);
      expect(view.line.state).toBe("over_capacity");
      expect(view.running.filter((r) => r.overLimit)).toEqual([]);
      expect(view.waiting.filter((w) => w.stuck)).toEqual([]);
      expectAgreement(view, nowMin);
      for (const n of await notified(c, view, nowMin)) {
        expect(n.level).toBe("note");
        expect(n.title).not.toMatch(/stuck/i);
      }
    }
  });
});

describe("a real problem still warns, naming the ticket or slot and the cause (BOS-4671)", () => {
  async function oneRunning(c: Ctx, j: Partial<Job>) {
    const id = await approved(c, "Checking", -200);
    await job(c, id, { state: "running", startMin: 0, ...j });
    return id;
  }

  it("a check that has written nothing for 20 minutes", async () => {
    const c = (ctx = await setup());
    await records(c, [44, 61, 75]);
    await oneRunning(c, { outputMin: 10 });
    const view = await viewAt(c, 31);
    expect(view.line).toMatchObject({ state: "stuck", cause: "check_too_long", title: expect.stringMatching(/^The merge check of \S+ has written nothing for 21 min$/), reason: expect.stringMatching(/looks hung/) });
    expect(view.running[0]).toMatchObject({ overLimit: true, stall: { why: "silent", forMin: 21 } });
    expectAgreement(view, 31);
    expect(await notified(c, view, 31)).toEqual([expect.objectContaining({ level: "flag", title: expect.stringContaining("Merges are stuck: The merge check of") })]);
  });

  it("a check still writing but well past the usual time", async () => {
    const c = (ctx = await setup());
    await records(c, [50, 55, 60]);
    await oneRunning(c, { outputMin: 99 });
    const view = await viewAt(c, 100);
    expect(view.line).toMatchObject({ state: "stuck", cause: "check_too_long", title: expect.stringMatching(/has been in its check for 1 h 40 min$/), reason: expect.stringMatching(/well over the usual time for a full check on that machine/) });
    expect(view.running[0]).toMatchObject({ stall: { why: "too_long", limitMin: 83 } });
    expectAgreement(view, 100);
  });

  it("a push to main that is not finishing", async () => {
    const c = (ctx = await setup());
    const id = await approved(c, "Pushing", -200);
    const view = await viewAt(c, 70, { runningMerges: () => [{ ticketId: id, startedAt: at(0).toISOString(), startedBy: "the reviewer", pushingSince: at(0).toISOString() }] });
    expect(view.line).toMatchObject({ state: "stuck", title: expect.stringMatching(/has been pushing to main for 1 h 10 min$/) });
    expectAgreement(view, 70);
  });

  it("a merge slot left empty while tickets wait", async () => {
    const c = (ctx = await setup());
    await approved(c, "Waiting", -30);
    await landed(c, -5);
    const view = await viewAt(c, 0, { emptySeatSince: async () => at(-8).getTime() });
    expect(view.line).toMatchObject({ state: "stuck", cause: "empty_seat", title: "A place in the merge line has been empty for 8 min" });
    expectAgreement(view, 0);
  });

  it("no check holding any slot for 10 minutes while a ticket waits, and not sooner", async () => {
    const c = (ctx = await setup());
    await approved(c, "Waiting", -30);
    await landed(c, -90);
    const last = await job(c, await ticket(c, "Sent back", { systemState: "in_progress" }), { state: "failed", startMin: -60, endMin: -8, outputMin: -8 });
    expect((await viewAt(c, 0, free)).line.state).not.toBe("stuck");
    await c.db.update(checkJobs).set({ endedAt: at(-12), lastOutputAt: at(-12) }).where(eq(checkJobs.id, last));
    const view = await viewAt(c, 0, free);
    expect(view.line).toMatchObject({ state: "stuck", cause: "no_landing", reason: expect.stringMatching(/no check is running/) });
    expectAgreement(view, 0);
  });
});

describe("the expected time comes from the recorded checks (BOS-4671)", () => {
  async function running(c: Ctx, nowMin: number) {
    const [row] = await c.db.select({ id: checkJobs.id }).from(checkJobs).where(eq(checkJobs.state, "running"));
    await c.db.update(checkJobs).set({ lastOutputAt: at(nowMin - 1) }).where(eq(checkJobs.id, row!.id));
    return viewAt(c, nowMin);
  }
  const start = async (c: Ctx) => job(c, await approved(c, "Checking", -30), { state: "running", startMin: 0 });

  it("a slow machine whose full checks take about two hours is late only past one and a half times that", async () => {
    const c = (ctx = await setup());
    await records(c, [100, 110, 120]);
    await start(c);
    expect((await running(c, 160)).line.state).not.toBe("stuck");
    expect((await running(c, 170)).line.state).toBe("stuck");
  });

  it("leaves out jobs stored as full that ran only the quick check", async () => {
    const c = (ctx = await setup());
    await records(c, [100, 110, 120]);
    await records(c, [4, 5, 6, 7, 8], false);
    await start(c);
    expect((await running(c, 160)).line.state).not.toBe("stuck");
  });

  it("a new install with no full-check record calls no writing check late, however long it takes", async () => {
    const c = (ctx = await setup());
    await records(c, [4, 5, 6], false);
    await start(c);
    expect((await running(c, 600)).line.state).not.toBe("stuck");
  });

  it("judges each check by the machine it runs on", async () => {
    const c = (ctx = await setup());
    const [worker] = await c.db.insert(checkWorkers).values({ name: "Slow box", tokenHash: randomBytes(16).toString("hex"), companyIds: [c.company.id] }).returning({ id: checkWorkers.id });
    await records(c, [20, 22, 24]);
    await records(c, [100, 110, 120], true, worker!.id);
    const id = await start(c);
    expect((await running(c, 40)).line.state).toBe("stuck");
    await c.db.update(checkJobs).set({ workerId: worker!.id }).where(eq(checkJobs.id, id));
    expect((await running(c, 40)).line.state).not.toBe("stuck");
  });
});

describe("a restart or runner swap in the middle of a check raises nothing by itself (BOS-4671)", () => {
  it("is quiet while the check wrote lately, even with the runner away and the job queued again", async () => {
    const c = (ctx = await setup());
    await landed(c, -90);
    await job(c, await approved(c, "Checking", -100), { state: "queued", startMin: -80, outputMin: -2 });
    await approved(c, "Behind", -90);
    const view = await viewAt(c, 0, { runnerConnected: async () => false });
    expect(view.line.state).not.toBe("stuck");
    expect(view.waiting.filter((w) => w.stuck)).toEqual([]);
    expectAgreement(view, 0);
  });

  it("does not count silence or an empty slot from before the server started", async () => {
    const c = (ctx = await setup());
    await landed(c, -90);
    await job(c, await approved(c, "Checking", -100), { state: "running", startMin: -80, outputMin: -30 });
    await approved(c, "Behind", -90);
    expect((await viewAt(c, 0, { listeningSince: at(-2) })).line.state).not.toBe("stuck");
    expect((await viewAt(c, 0, { listeningSince: at(-25) })).line).toMatchObject({ state: "stuck", cause: "check_too_long" });
    await c.db.delete(checkJobs);
    expect((await viewAt(c, 0, { listeningSince: at(-2) })).line.state).not.toBe("stuck");
    expect((await viewAt(c, 0, { listeningSince: at(-25) })).line).toMatchObject({ state: "stuck", cause: "no_landing" });
  });

  it("warns once the runner has stayed away and nothing has written for long", async () => {
    const c = (ctx = await setup());
    await landed(c, -90);
    await job(c, await approved(c, "Checking", -100), { state: "queued", startMin: -80, outputMin: -50 });
    const view = await viewAt(c, 0, { runnerConnected: async () => false });
    expect(view.line).toMatchObject({ state: "stuck", cause: "gate_fault", reason: expect.stringMatching(/no runner is connected/i) });
    expectAgreement(view, 0);
  });
});

const free: Deps = { queueStatus: async () => ({ mode: "server", slots: 5, running: 0, waiting: 0 }), queueDetail: async () => ({ slots: 5, busy: [], mainRed: false, fixRef: null }) };

/** An open "nothing has landed" fault card, with the key the stuck-work ledger gives it. */
async function noLanding(c: Ctx, key: string) {
  await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "No merge has landed for 45 minutes.", options: ["Got it"], recommendedOption: "Got it", tier: "ceo", context: { type: "question", decisionsKind: "alert:fault", fault: { kind: "no-landing", key } } });
}

describe("the open 'nothing has landed' fault (BOS-4671)", () => {
  it("stays red for a GitHub CI wait past its limit while another check writes", async () => {
    const c = (ctx = await setup());
    await job(c, await approved(c, "Checking", -60), { state: "running", startMin: 0, outputMin: 9 });
    await noLanding(c, "no-landing:p");
    expect((await viewAt(c, 10)).line.state).not.toBe("stuck");
    await noLanding(c, "no-landing:p:ci:t:1");
    const view = await viewAt(c, 10);
    expect(view.line).toMatchObject({ state: "stuck", cause: "fault", others: 0 });
    expectAgreement(view, 10);
  });

  it("is quiet just after a runner swap queued the check again, and red once nothing has written for long", async () => {
    const c = (ctx = await setup());
    await landed(c, -90);
    const id = await job(c, await approved(c, "Checking", -100), { state: "queued", startMin: -80, outputMin: -2 });
    await noLanding(c, "no-landing:p");
    const view = await viewAt(c, 0, free);
    expect(view.running).toEqual([]);
    expect(view.line.state).not.toBe("stuck");
    expectAgreement(view, 0);
    await c.db.update(checkJobs).set({ lastOutputAt: at(-30) }).where(eq(checkJobs.id, id));
    expect((await viewAt(c, 0, free)).line).toMatchObject({ state: "stuck", cause: "fault" });
  });
});

describe("a check worker shared with another company (BOS-4671)", () => {
  async function twoCompanies(takes: "both" | "checks" = "both") {
    const c = (ctx = await setup());
    const { company } = (await c.post("/api/companies", { name: "Beta Co" })).json() as { company: { id: string } };
    const project = (await c.post(`/api/companies/${company.id}/projects`, { name: "Shop" })).json() as { id: string };
    const other: Ctx = { ...c, company, project };
    const [worker] = await c.db.insert(checkWorkers).values({ name: "Shared box", tokenHash: randomBytes(16).toString("hex"), companyIds: [c.company.id, company.id], takes }).returning({ id: checkWorkers.id });
    await landed(c, -90);
    await approved(c, "Waiting", -30);
    const theirs = await job(other, await approved(other, "Secret of Beta", -30), { state: "running", startMin: -20, outputMin: -1, workerId: worker!.id });
    return { c, theirs };
  }

  it("is waiting, not stuck, while the other company's check writes, and stuck once the worker is silent or idle", async () => {
    const { c, theirs } = await twoCompanies();
    const view = await viewAt(c, 0, free);
    expect(view.line.state).not.toBe("stuck");
    expect(view.waiting.filter((w) => w.stuck)).toEqual([]);
    expect(JSON.stringify(view)).not.toContain("Secret of Beta");
    await c.db.update(checkJobs).set({ lastOutputAt: at(-30) }).where(eq(checkJobs.id, theirs));
    expect((await viewAt(c, 0, free)).line).toMatchObject({ state: "stuck", cause: "no_landing" });
    await c.db.update(checkJobs).set({ state: "passed", endedAt: at(-12), lastOutputAt: at(-12) }).where(eq(checkJobs.id, theirs));
    expect((await viewAt(c, 0, free)).line).toMatchObject({ state: "stuck", cause: "no_landing" });
  });

  it("does not count a worker that takes no merge checks", async () => {
    const { c } = await twoCompanies("checks");
    expect((await viewAt(c, 0, free)).line).toMatchObject({ state: "stuck", cause: "no_landing" });
  });
});

describe("a red main has its own answer, never 'merging, but slowly' (BOS-4671)", () => {
  const red: Deps = { queueStatus: free.queueStatus, queueDetail: async () => ({ slots: 5, busy: [], mainRed: true, fixRef: null }) };
  async function redMain(sinceMin: number) {
    const c = (ctx = await setup());
    await c.db.update(projects).set({ mainState: "red", mainStateSince: at(sinceMin) }).where(eq(projects.id, c.project.id));
    for (let i = 0; i < 3; i++) await approved(c, `Held ${i}`, -200 - i);
    return c;
  }

  it("is stuck when nobody is fixing it, and quiet in its first minutes", async () => {
    const c = await redMain(-300);
    const view = await viewAt(c, 0, red);
    expect(view.line).toMatchObject({ state: "stuck", cause: "main_red", title: "Main is failing its check and nobody is fixing it" });
    expectAgreement(view, 0);
    expect(await notified(c, view, 0)).toEqual([expect.objectContaining({ level: "flag", title: expect.stringContaining("Merges are stuck: Main is failing") })]);
    await c.db.update(projects).set({ mainStateSince: at(-5) }).where(eq(projects.id, c.project.id));
    expect((await viewAt(c, 0, red)).line).toEqual({ state: "healthy" });
  });

  it("is held, without the red warning, while a marked fix is in work; stuck when that fix is blocked", async () => {
    const c = await redMain(-300);
    const fix = await ticket(c, "Fix main", { systemState: "in_progress", fixesMergeCheck: true });
    const view = await viewAt(c, 0, red);
    expect(view.line).toMatchObject({ state: "held_behind_fix", held: 3, fixes: [{ ticketId: fix }] });
    expectAgreement(view, 0);
    await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, fix));
    expect((await viewAt(c, 0, red)).line).toMatchObject({ state: "stuck", cause: "fix_stalled" });
  });

  it("knows a fix by its check queued as main's fix, without the mark", async () => {
    const c = await redMain(-300);
    const fix = await ticket(c, "Fix the red test", { systemState: "in_progress" });
    const id = await job(c, fix, { state: "queued", startMin: -1 });
    await c.db.update(checkJobs).set({ fixesMain: true, startedAt: null }).where(eq(checkJobs.id, id));
    expect((await viewAt(c, 0, red)).line).toMatchObject({ state: "held_behind_fix", held: 3, fixes: [{ ticketId: fix }] });
  });
});

describe("the verdict itself (BOS-4671)", () => {
  const now = at(0);
  const run = (overLimit: boolean) => ({ what: "merge_check", overLimit, ref: "X-1", title: "One", minutes: 50, phase: "checking" });
  const waitingRow = { ticketId: "w", ref: "X-2", title: "Two", minutes: 120, state: "waiting_for_turn", label: "waiting", stuck: false, actor: "system", decisionId: null };
  const input = (running: unknown[]): HealthInput => ({ running: running as never, waiting: [waitingRow] as never, recent: [{ result: "merged", at: at(-100).toISOString() }] as never, slots: 5 });
  const grown = { id: "f", kind: "queue-growing", words: "The queue has grown for an hour.", since: at(-60).toISOString(), ownerLevel: false, holder: null };

  it("a grown queue or a long gap between landings does not turn the warning on while every running check is working", () => {
    expect(mergeLineHealth(input([run(false)]), { now, busyAt: now.getTime(), faults: [grown, { ...grown, id: "n", kind: "no-landing" }] }).state).not.toBe("stuck");
    expect(mergeLineHealth(input([run(true)]), { now, faults: [grown] })).toMatchObject({ state: "stuck", cause: "fault" });
    expect(mergeLineHealth(input([]), { now, faults: [grown] })).toMatchObject({ state: "stuck", cause: "fault" });
  });

  it("'nothing has merged' counts from when a slot was last busy, not only the last landing", () => {
    expect(mergeLineHealth(input([]), { now, busyAt: at(-5).getTime() }).state).not.toBe("stuck");
    expect(mergeLineHealth(input([]), { now, busyAt: at(-15).getTime() })).toMatchObject({ state: "stuck", cause: "no_landing" });
  });
});
