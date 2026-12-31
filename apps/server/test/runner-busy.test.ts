// BOS-1845: what keeps a runner busy (runner-busy.ts, BOS-1471). The runner drain and the quiet-host wait of a server update
// both read it, so the two rules are pinned here on seeded rows: `workOnly` (owner chat and CEO reply runs never hold a swap)
// and `onRunnerOnly` (jobs on a separate check worker never hold a runner swap). All rows are made up; no clocks involved.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import type { Db } from "../src/db/client.js";
import { checkJobs, checkWorkers, companies, projects, runs, tickets } from "../src/db/schema.js";
import { checkJobsByCompany, runnerBusy, runnerChecks, runsByCompany, serverWaitChecks } from "../src/services/runner-busy.js";
import { holdWaitChecks, type Hold } from "../src/services/maintenance.js";
import { tieView } from "../src/services/update-chain.js";
import { wrapUpWords } from "@boss-man/shared";

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await openPglite());
});
afterEach(async () => {
  await close();
});

async function seedCompany(name: string, prefix: string | null = null) {
  const [c] = await db.insert(companies).values({ name, ...(prefix ? { ticketPrefix: prefix } : {}) }).returning();
  const [p] = await db.insert(projects).values({ companyId: c!.id, name: `${name} project` }).returning();
  const [t] = await db.insert(tickets).values({ companyId: c!.id, projectId: p!.id, title: `${name} work` }).returning();
  return { companyId: c!.id, projectId: p!.id, ticketId: t!.id, ticketNumber: t!.number };
}
type Seed = Awaited<ReturnType<typeof seedCompany>>;

const run = (s: Seed, purpose: string | null, ended = false) => db.insert(runs).values({ companyId: s.companyId, purpose, ...(ended ? { endedAt: new Date() } : {}) });
const job = (s: Seed, state: string, opts: { workerId?: string; kind?: string; scope?: string; startedAt?: Date; endedAt?: Date; ticketId?: string } = {}) =>
  db.insert(checkJobs).values({
    companyId: s.companyId,
    projectId: s.projectId,
    ticketId: opts.ticketId ?? s.ticketId,
    kind: opts.kind ?? "merge",
    scope: opts.scope ?? "full",
    commit: "abc",
    tree: randomUUID(),
    state,
    workerId: opts.workerId ?? null,
    startedAt: opts.startedAt ?? null,
    endedAt: opts.endedAt ?? null,
  });
async function worker() {
  const [w] = await db.insert(checkWorkers).values({ name: "worker-1", tokenHash: randomUUID() }).returning();
  return w!.id;
}

describe("runsByCompany", () => {
  it("counts only live runs, per company", async () => {
    const a = await seedCompany("Alpha");
    const b = await seedCompany("Beta");
    await run(a, "work");
    await run(a, null);
    await run(a, "work", true);
    await run(b, "work");
    expect(await runsByCompany(db)).toEqual(new Map([[a.companyId, 2], [b.companyId, 1]]));
  });

  it("workOnly leaves out chat and reply runs but keeps runs with no purpose", async () => {
    const a = await seedCompany("Alpha");
    const b = await seedCompany("Beta");
    await run(a, "chat");
    await run(a, "reply");
    await run(a, "work");
    await run(a, null);
    await run(b, "chat");
    const all = await runsByCompany(db);
    expect(all.get(a.companyId)).toBe(4);
    expect(all.get(b.companyId)).toBe(1);
    const work = await runsByCompany(db, true);
    expect(work.get(a.companyId)).toBe(2);
    expect(work.has(b.companyId)).toBe(false); // a company with only chat runs is not listed
  });

  it("is empty when nothing is live", async () => {
    const a = await seedCompany("Alpha");
    await run(a, "work", true);
    expect((await runsByCompany(db)).size).toBe(0);
  });
});

describe("checkJobsByCompany", () => {
  it("counts only running jobs; queued and finished ones do not hold anything", async () => {
    const a = await seedCompany("Alpha");
    const b = await seedCompany("Beta");
    await job(a, "running");
    await job(a, "running");
    await job(a, "queued");
    await job(a, "passed", { endedAt: new Date() });
    await job(a, "failed", { endedAt: new Date() });
    await job(b, "running");
    expect(await checkJobsByCompany(db)).toEqual(new Map([[a.companyId, 2], [b.companyId, 1]]));
  });

  it("onRunnerOnly leaves out jobs on a check worker", async () => {
    const a = await seedCompany("Alpha");
    const b = await seedCompany("Beta");
    const w = await worker();
    await job(a, "running");
    await job(a, "running", { workerId: w });
    await job(b, "running", { workerId: w });
    expect((await checkJobsByCompany(db)).get(a.companyId)).toBe(2);
    expect((await checkJobsByCompany(db)).get(b.companyId)).toBe(1);
    const onRunner = await checkJobsByCompany(db, true);
    expect(onRunner.get(a.companyId)).toBe(1);
    expect(onRunner.has(b.companyId)).toBe(false);
  });
});

describe("a dead running row on a runner (BOS-1982)", () => {
  it("is not waited on once its last sign of life is past the stuck window; the server-update wait still counts it", async () => {
    const a = await seedCompany("Alpha");
    const at = new Date("2026-11-20T10:00:00Z");
    const ago = (m: number) => new Date(at.getTime() - m * 60_000);
    // never printed, started 30 min ago: dead; printed 19 min ago: live; printed 25 min ago: dead.
    await job(a, "running", { startedAt: ago(30) });
    const [live] = await db.insert(checkJobs).values({ companyId: a.companyId, projectId: a.projectId, ticketId: a.ticketId, kind: "merge", scope: "full", commit: "c", tree: randomUUID(), state: "running", startedAt: ago(90), lastOutputAt: ago(19) }).returning();
    await db.insert(checkJobs).values({ companyId: a.companyId, projectId: a.projectId, ticketId: a.ticketId, kind: "merge", scope: "quick", commit: "c", tree: randomUUID(), state: "running", startedAt: ago(90), lastOutputAt: ago(25) });
    expect((await checkJobsByCompany(db, true, at)).get(a.companyId)).toBe(1);
    expect((await runnerChecks(db, at)).map((c) => c.scope)).toEqual(["full"]);
    expect((await runnerBusy(db, true, at)).checksTotal).toBe(1);
    // Not for the server-update wait (all running rows), and nothing is changed in the rows.
    expect((await checkJobsByCompany(db, false, at)).get(a.companyId)).toBe(3);
    expect(live!.state).toBe("running");
  });
});

describe("runnerBusy", () => {
  it("adds work runs and running checks per company, with totals, and ignores chat and reply runs", async () => {
    const a = await seedCompany("Alpha");
    const b = await seedCompany("Beta");
    await run(a, "work");
    await run(a, "chat");
    await run(b, "reply");
    await job(a, "running");
    await job(b, "running");
    await job(b, "running");
    const busy = await runnerBusy(db);
    expect(busy.runs).toEqual(new Map([[a.companyId, 1]]));
    expect(busy.checks).toEqual(new Map([[a.companyId, 1], [b.companyId, 2]]));
    expect(busy.byCompany).toEqual(new Map([[a.companyId, 2], [b.companyId, 2]]));
    expect(busy.runsTotal).toBe(1);
    expect(busy.checksTotal).toBe(3);
  });

  it("a company with only a check on a worker is busy for the update wait but not for a runner swap", async () => {
    const a = await seedCompany("Alpha");
    const w = await worker();
    await job(a, "running", { workerId: w });
    const update = await runnerBusy(db);
    expect(update.byCompany.get(a.companyId)).toBe(1);
    expect(update.checksTotal).toBe(1);
    const swap = await runnerBusy(db, true);
    expect(swap.byCompany.size).toBe(0);
    expect(swap.checksTotal).toBe(0);
  });

  it("an idle server gives empty maps and zero totals", async () => {
    const busy = await runnerBusy(db);
    expect(busy.byCompany.size).toBe(0);
    expect(busy.runsTotal + busy.checksTotal).toBe(0);
  });
});

describe("runnerChecks", () => {
  const AT = new Date("2026-01-01T12:00:00Z");
  const minutesBefore = (m: number) => new Date(AT.getTime() - m * 60_000);

  it("lists running checks on a runner, oldest first, with the ticket ref and minutes running; skips worker and queued jobs", async () => {
    const a = await seedCompany("Alpha", "ALP");
    const w = await worker();
    await job(a, "running", { kind: "merge", scope: "full", startedAt: minutesBefore(5) });
    await job(a, "running", { kind: "pre_review", scope: "quick", startedAt: minutesBefore(20) });
    await job(a, "running", { workerId: w, startedAt: minutesBefore(30) });
    await job(a, "queued");
    const out = await runnerChecks(db, AT);
    expect(out.map((c) => c.kind)).toEqual(["pre_review", "merge"]);
    expect(out[0]).toMatchObject({ ticket: `ALP-${a.ticketNumber}`, scope: "quick", runningForMinutes: 20, startedAt: minutesBefore(20).toISOString(), usuallyMinutes: null });
    expect(out[1]!.runningForMinutes).toBe(5);
  });

  it("falls back to the ticket prefix T when the company has none", async () => {
    const a = await seedCompany("Alpha");
    await db.update(companies).set({ ticketPrefix: "" });
    await job(a, "running", { startedAt: minutesBefore(1) });
    const [c] = await runnerChecks(db, AT);
    expect(c!.ticket).toBe(`T-${a.ticketNumber}`);
  });

  it("usuallyMinutes is the mean of the last five passed checks of the same kind and scope, at least 1", async () => {
    const a = await seedCompany("Alpha");
    await job(a, "running", { kind: "merge", scope: "full", startedAt: minutesBefore(2) });
    // Six passed merge/full checks: one old 100-minute outlier, then five of 10 minutes; only the newest five count.
    await job(a, "passed", { kind: "merge", scope: "full", startedAt: new Date("2025-12-01T00:00:00Z"), endedAt: new Date("2025-12-01T01:40:00Z") });
    for (let i = 0; i < 5; i++) {
      const start = new Date(Date.UTC(2025, 11, 10 + i, 0, 0, 0));
      await job(a, "passed", { kind: "merge", scope: "full", startedAt: start, endedAt: new Date(start.getTime() + 10 * 60_000) });
    }
    // Other kind/scope and failed jobs are not part of the mean.
    await job(a, "passed", { kind: "merge", scope: "quick", startedAt: new Date("2025-12-20T00:00:00Z"), endedAt: new Date("2025-12-20T03:00:00Z") });
    await job(a, "failed", { kind: "merge", scope: "full", startedAt: new Date("2025-12-21T00:00:00Z"), endedAt: new Date("2025-12-21T03:00:00Z") });
    const [c] = await runnerChecks(db, AT);
    expect(c!.usuallyMinutes).toBe(10);
  });

  it("a very short usual run rounds up to 1 minute, and a job with no start time shows 0 minutes", async () => {
    const a = await seedCompany("Alpha");
    await job(a, "running", { kind: "pre_review", scope: "quick" });
    await job(a, "passed", { kind: "pre_review", scope: "quick", startedAt: new Date("2025-12-01T00:00:00Z"), endedAt: new Date("2025-12-01T00:00:05Z") });
    const [c] = await runnerChecks(db, AT);
    expect(c).toMatchObject({ startedAt: null, runningForMinutes: 0, usuallyMinutes: 1 });
  });

  it("never reports a negative running time when the clock is before the start", async () => {
    const a = await seedCompany("Alpha");
    await job(a, "running", { startedAt: minutesBefore(-10) });
    const [c] = await runnerChecks(db, AT);
    expect(c!.runningForMinutes).toBe(0);
  });

  it("is empty with nothing running", async () => {
    expect(await runnerChecks(db, AT)).toEqual([]);
  });
});

// BOS-4473: on 20 Dec 10:50 the wrap-up banner for an approved server update said "Waiting for 1 check (BOS-3472)" while
// three full merge checks ran (one on the company runner, two on a check worker) and the quiet wait and its card said 3.
// The banner read runnerChecks; the quiet wait counts serverWaitChecks. holdWaitChecks is now the one rule for both.
describe("holdWaitChecks: the checks a hold's banner names are the ones its next step waits for (BOS-4473)", () => {
  const at = new Date(); // every time below is worked out from this run's clock
  const minutesBefore = (m: number) => new Date(at.getTime() - m * 60_000);
  const server = { decisionId: null, approvedAt: minutesBefore(60).toISOString(), stage: "approved" as const, trialEndsAt: null, joinedAt: minutesBefore(50).toISOString(), joinedLive: false };
  const runnerTie = { queuedAt: minutesBefore(55).toISOString(), stage: "queued" as const, startsAt: null, why: null, joinedAt: minutesBefore(50).toISOString() };
  const hold = (extra: Partial<Hold>): Hold => ({ reason: "wrap-up", kind: "wrapup", since: minutesBefore(50).toISOString(), deadline: minutesBefore(-10).toISOString(), minutes: 60, ...extra });

  /** The 20 Dec shape: full merge checks from 44, 29 and 14 minutes before, the newest on the runner, plus a worker's quick check. */
  async function seedTwentyDec() {
    const a = await seedCompany("Alpha", "ALP");
    const w = await worker();
    await job(a, "running", { workerId: w, kind: "merge", scope: "full", startedAt: minutesBefore(44) });
    await job(a, "running", { workerId: w, kind: "merge", scope: "full", startedAt: minutesBefore(29) });
    await job(a, "running", { kind: "merge", scope: "full", startedAt: minutesBefore(14) });
    await job(a, "running", { workerId: w, kind: "pre_review", scope: "quick", startedAt: minutesBefore(5) });
    return a;
  }

  it("fails on the old rule: a server-tied wrap-up names every check the quiet wait counts, not just the runner's one", async () => {
    await seedTwentyDec();
    const got = await holdWaitChecks(db, hold({ tie: { server, runner: runnerTie } }), at);
    // The old banner read runnerChecks: 1. The quiet wait counts 3 (the worker's quick check is let run by its hold).
    expect((await runnerChecks(db, at)).length).toBe(1);
    expect(got.list.length + got.extra).toBe(await serverWaitChecks(db));
    expect(got.list.map((c) => c.runningForMinutes)).toEqual([44, 29, 14]);
    expect(got.list.every((c) => c.kind === "merge")).toBe(true);
  });

  it("the banner says 3 and names all three checks, two started before the wrap-up and one after, as the update wait counts", async () => {
    const a = await seedCompany("Alpha", "ALP");
    const w = await worker();
    const ticket = async (title: string) => (await db.insert(tickets).values({ companyId: a.companyId, projectId: a.projectId, title }).returning())[0]!;
    const [t1, t2, t3] = [await ticket("first"), await ticket("second"), await ticket("third")];
    const wrapSince = minutesBefore(20); // the wrap-up starts between the second and the third check
    await job(a, "running", { workerId: w, kind: "merge", scope: "full", startedAt: minutesBefore(44), ticketId: t1.id });
    await job(a, "running", { workerId: w, kind: "merge", scope: "full", startedAt: minutesBefore(29), ticketId: t2.id });
    await job(a, "running", { kind: "merge", scope: "full", startedAt: minutesBefore(14), ticketId: t3.id });
    const h = hold({ since: wrapSince.toISOString(), wrapSince: wrapSince.toISOString(), tie: { server } });
    const got = await holdWaitChecks(db, h, at);
    const waitingOn = await serverWaitChecks(db); // the update wait's own count (its waitingOn and card)
    expect(waitingOn).toBe(3);
    // The same call noteWrapBanner makes, so this is the banner text the record keeps and the owner reads.
    const words = wrapUpWords(tieView(h.tie, wrapSince.toISOString()), 0, (iso) => iso.slice(11, 16), got.list.length + got.extra, at.getTime(), got.list.map((c) => c.ticket));
    expect(words.banner).toContain(`Waiting for 3 checks (ALP-${t1.number}, ALP-${t2.number}, ALP-${t3.number}) to finish.`);
  });

  it("adds the in-process gate's checks as unnamed, the same sum as the deploy wait's checksRunning", async () => {
    await seedTwentyDec();
    const got = await holdWaitChecks(db, hold({ tie: { server } }), at, 2);
    expect(got.list.length + got.extra).toBe(2 + (await serverWaitChecks(db)));
    expect(got.extra).toBe(2);
  });

  it("a wrap-up tied only to a runner update, or whose server update is live, names the runner swap's checks", async () => {
    await seedTwentyDec();
    const runnerOnly = await holdWaitChecks(db, hold({ tie: { runner: runnerTie } }), at, 2);
    expect(runnerOnly).toEqual({ list: await runnerChecks(db, at), extra: 0 });
    const live = await holdWaitChecks(db, hold({ tie: { server: { ...server, stage: "live-trial", doneAt: minutesBefore(1).toISOString() }, runner: runnerTie } }), at);
    expect(live.list.length).toBe(1);
  });

  it("names none for a wrap-up tied to nothing, a build, or a hold that forces or ignores checks", async () => {
    await seedTwentyDec();
    expect(await holdWaitChecks(db, hold({}), at, 1)).toEqual({ list: [], extra: 0 });
    expect(await holdWaitChecks(db, hold({ kind: "building" }), at)).toEqual({ list: [], extra: 0 });
    expect(await holdWaitChecks(db, hold({ tie: { server }, force: true }), at)).toEqual({ list: [], extra: 0 });
    expect(await holdWaitChecks(db, hold({ kind: "update", ignoreChecks: true }), at)).toEqual({ list: [], extra: 0 });
    // A runner drain (not a wrap-up) keeps the swap's own set.
    expect((await holdWaitChecks(db, hold({ kind: "update" }), at)).list.length).toBe(1);
  });
});
