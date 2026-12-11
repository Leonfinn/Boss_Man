// BOS-4088: queue-growth measures only servable queued checks, excluding merge jobs withheld by the merge train
// (trainHeld) and non-fixesMain merges held by a red main, matching checkQueue.serving().
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue } from "../src/services/check-queue.js";
import { resetTrains, trainFor } from "../src/services/merge-train.js";
import {
  OLDEST_WAIT_MIN,
  lengthGrowing,
  queueGrowing,
  queueGrowthOverReason,
  queueNow,
  recordQueueReading,
} from "../src/services/queue-growth.js";

const MIN = 60_000;
const shared = openPglite();

afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());
afterEach(() => resetTrains());

async function setup(opts: { train?: boolean } = {}) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [proj] = await db.insert(projects).values({ companyId: co!.id, name: "App", mainState: "green" }).returning();
  const q = checkQueue(db);
  await q.setTrain(opts.train ?? true);
  let seq = 0;
  const addTicket = async (projectId = proj!.id, companyId = co!.id) => {
    seq++;
    const [t] = await db.insert(tickets).values({ companyId, projectId, title: `Ticket ${seq}`, number: seq }).returning();
    return t!.id;
  };
  const addJob = async (
    ticketId: string,
    at: Date,
    over: Partial<typeof checkJobs.$inferInsert> = {},
  ) => {
    const [j] = await db
      .insert(checkJobs)
      .values({
        companyId: co!.id,
        projectId: proj!.id,
        ticketId,
        kind: "merge",
        scope: "full",
        commit: "a".repeat(40),
        tree: "b".repeat(40),
        state: "queued",
        queuedAt: at,
        ...over,
      })
      .returning();
    return j!;
  };
  return { db, q, companyId: co!.id, projectId: proj!.id, addTicket, addJob };
}

describe("queueNow and queueGrowing: servable queued checks only (BOS-4088)", () => {
  it("excludes merge jobs withheld by the merge train (trainHeld) from len and oldestMin", async () => {
    const s = await setup({ train: true });
    const now = new Date("2026-12-10T07:43:00Z");

    const seated = await s.addTicket();
    const waiter = await s.addTicket();
    const seeded = await s.addTicket();
    const quick = await s.addTicket();
    const fixMain = await s.addTicket();

    // Seat 1 holds `seated`; `waiter` is waiting for a seat; `seeded` is withheld by restart seedOrder.
    const { train } = trainFor(s.projectId, 1);
    train.seedOrder([seated, seeded], 10 * MIN);
    train.join(seated, { priority: 1, place: 1 });
    train.join(waiter, { priority: 1, place: 2 });
    expect(train.seated(seated)).toBe(true);
    expect(train.seated(waiter)).toBe(false);

    // Unservable hours-old merge jobs (426 min and 300 min ago) must not count.
    await s.addJob(waiter, new Date(now.getTime() - 426 * MIN), { kind: "merge", fixesMain: false });
    await s.addJob(seeded, new Date(now.getTime() - 300 * MIN), { kind: "merge", fixesMain: false });

    // Servable jobs: seated merge (62 min), pre_review (20 min), and a fixesMain merge for a waiting ticket (40 min).
    const oldestServableAt = new Date(now.getTime() - 62 * MIN);
    await s.addJob(seated, oldestServableAt, { kind: "merge", fixesMain: false });
    await s.addJob(quick, new Date(now.getTime() - 20 * MIN), { kind: "pre_review", scope: "quick" });
    await s.addJob(fixMain, new Date(now.getTime() - 40 * MIN), { kind: "merge", fixesMain: true });
    // Even if waiter also has a fixesMain merge job, fixesMain bypasses trainHeld (matches checkQueue.serving()).
    await s.addJob(waiter, new Date(now.getTime() - 10 * MIN), { kind: "merge", fixesMain: true });

    const snap = await queueNow(s.db, s.companyId);
    expect(snap.len).toBe(4);
    expect(snap.oldestQueuedAt?.toISOString()).toBe(oldestServableAt.toISOString());

    const g = await queueGrowing(s.db, s.companyId, now);
    expect(g.len).toBe(4);
    expect(g.oldestMin).toBe(62);
  });

  it("excludes non-fixesMain merge jobs held by a red main while still counting fixesMain, pre_review, and green projects", async () => {
    const s = await setup({ train: false });
    const now = new Date("2026-12-10T08:00:00Z");

    await s.db.update(projects).set({ mainState: "red" }).where(eq(projects.id, s.projectId));
    const [greenProj] = await s.db
      .insert(projects)
      .values({ companyId: s.companyId, name: "Other", mainState: "green" })
      .returning();

    const redMerge = await s.addTicket();
    const redFix = await s.addTicket();
    const redQuick = await s.addTicket();
    const greenMerge = await s.addTicket(greenProj!.id);

    // Held by red main (240 min old): excluded.
    await s.addJob(redMerge, new Date(now.getTime() - 240 * MIN), { kind: "merge", fixesMain: false });
    // Servable on red project: fixesMain (35 min) and pre_review (50 min).
    const oldestServableAt = new Date(now.getTime() - 50 * MIN);
    await s.addJob(redFix, new Date(now.getTime() - 35 * MIN), { kind: "merge", fixesMain: true });
    await s.addJob(redQuick, oldestServableAt, { kind: "pre_review", scope: "quick" });
    // Servable on green project: ordinary merge (15 min).
    await s.addJob(greenMerge, new Date(now.getTime() - 15 * MIN), { projectId: greenProj!.id, kind: "merge", fixesMain: false });

    const snap = await queueNow(s.db, s.companyId);
    expect(snap.len).toBe(3);
    expect(snap.oldestQueuedAt?.toISOString()).toBe(oldestServableAt.toISOString());

    const g = await queueGrowing(s.db, s.companyId, now);
    expect(g.len).toBe(3);
    expect(g.oldestMin).toBe(50);
  });

  it("counts all queued merges when the merge train setting is off or no train is active for the project", async () => {
    const s = await setup({ train: false });
    const now = new Date("2026-12-10T08:00:00Z");

    const seated = await s.addTicket();
    const waiter = await s.addTicket();
    const { train } = trainFor(s.projectId, 1);
    train.join(seated, { priority: 1, place: 1 });
    train.join(waiter, { priority: 1, place: 2 });
    expect(train.seated(seated)).toBe(true);
    expect(train.seated(waiter)).toBe(false);

    const waiterAt = new Date(now.getTime() - 90 * MIN);
    await s.addJob(waiter, waiterAt, { kind: "merge" });
    await s.addJob(seated, new Date(now.getTime() - 10 * MIN), { kind: "merge" });

    // Merge train setting is off -> waiter is not withheld.
    expect(await queueNow(s.db, s.companyId)).toEqual({ len: 2, oldestQueuedAt: waiterAt });

    // Merge train setting on, but no train registered in memory (e.g. standby) -> not withheld.
    resetTrains();
    await s.q.setTrain(true);
    expect(await queueNow(s.db, s.companyId)).toEqual({ len: 2, oldestQueuedAt: waiterAt });
  });

  it("does not trigger queueGrowing when only a trainHeld or red-main merge has waited over 60 minutes", async () => {
    const s = await setup({ train: true });
    let t = new Date("2026-12-10T07:30:00Z");

    const seated = await s.addTicket();
    const waiter = await s.addTicket();
    const { train } = trainFor(s.projectId, 1);
    train.join(seated, { priority: 1, place: 1 });
    train.join(waiter, { priority: 1, place: 2 });
    expect(train.seated(seated)).toBe(true);

    // 426-minute-old trainHeld merge (BOS-4088 live incident shape) + seated merge only 15 min old.
    await s.addJob(waiter, new Date(t.getTime() - 426 * MIN), { kind: "merge" });
    await s.addJob(seated, new Date(t.getTime() - 15 * MIN), { kind: "merge" });

    // 3 flat passes, then 3 rising passes adding young pre_review checks.
    for (const add of [0, 0, 0, 1, 1, 1]) {
      for (let i = 0; i < add; i++) {
        await s.addJob(await s.addTicket(), t, { kind: "pre_review", scope: "quick" });
      }
      await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN);
    }

    const g = await queueGrowing(s.db, s.companyId, t);
    expect(g.len).toBe(4); // seated + 3 pre_review (waiter excluded)
    expect(g.oldestMin).toBeLessThanOrEqual(OLDEST_WAIT_MIN);
    expect(g.growing).toBe(false);
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toContain(`not over ${OLDEST_WAIT_MIN}`);
  });

  it("triggers on rising servable pre_review and seated merge jobs over 60 min, stays open on a plateau while overdue, and closes once wait drops <= 60 min", async () => {
    const s = await setup({ train: true });
    let t = new Date("2026-12-10T09:00:00Z");

    const seated = await s.addTicket();
    const waiter = await s.addTicket();
    const { train } = trainFor(s.projectId, 1);
    train.join(seated, { priority: 1, place: 1 });
    train.join(waiter, { priority: 1, place: 2 });
    expect(train.seated(seated)).toBe(true);

    // Unservable hours-old waiter stays queued the whole time.
    await s.addJob(waiter, new Date(t.getTime() - 300 * MIN), { kind: "merge" });
    // Oldest servable check is a seated merge queued 70 minutes ago.
    const seatedJob = await s.addJob(seated, new Date(t.getTime() - 70 * MIN), { kind: "merge" });

    // 6 passes: 1, 1, 1, 2, 3, 4 servable jobs -> rising 3 passes in a row.
    let lastRec: Awaited<ReturnType<typeof recordQueueReading>> | null = null;
    for (const add of [0, 0, 0, 1, 1, 1]) {
      for (let i = 0; i < add; i++) {
        await s.addJob(await s.addTicket(), t, { kind: "pre_review", scope: "quick" });
      }
      lastRec = await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN);
    }
    expect(lengthGrowing(lastRec!.readings)).toBe(true);
    expect(lastRec!.len).toBe(4);
    expect(lastRec!.oldestMin).toBe(75);

    const g1 = await queueGrowing(s.db, s.companyId, t);
    expect(g1).toEqual({ growing: true, len: 4, oldestMin: 76, before: 1 });
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toBeNull();

    // Once the old seated merge starts running, only young pre_review checks (<= 60 min) and the 300-min trainHeld waiter remain.
    await s.db.update(checkJobs).set({ state: "running", startedAt: t }).where(eq(checkJobs.id, seatedJob.id));
    const closeByAge = await queueGrowthOverReason(s.db, s.companyId, t);
    expect(closeByAge).toMatch(/the oldest waiting check has waited \d+ minutes, not over 60/);

    // Re-queue an old servable pre_review (> 60 min) and plateau for 3 passes: opening trigger turns false,
    // but an open fault must stay open while the overdue backlog still stands (BOS-4122).
    const overdueJob = await s.addJob(await s.addTicket(), new Date(t.getTime() - 80 * MIN), { kind: "pre_review", scope: "quick" });
    for (let i = 0; i < 3; i++) {
      await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN);
    }
    const g2 = await queueGrowing(s.db, s.companyId, t);
    expect(g2.oldestMin).toBeGreaterThan(OLDEST_WAIT_MIN);
    expect(g2.growing).toBe(false);
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toBeNull();

    // Once the overdue pre_review starts running, only <= 60 min checks remain and the closer clears.
    await s.db.update(checkJobs).set({ state: "running", startedAt: t }).where(eq(checkJobs.id, overdueJob.id));
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toMatch(/the oldest waiting check has waited \d+ minutes, not over 60/);
  });

  it("ignores queued jobs belonging to other companies", async () => {
    const s = await setup({ train: false });
    const now = new Date("2026-12-10T10:00:00Z");

    const [otherCo] = await s.db.insert(companies).values({ name: "Other Co" }).returning();
    const [otherProj] = await s.db.insert(projects).values({ companyId: otherCo!.id, name: "Other" }).returning();
    const otherTicket = await s.addTicket(otherProj!.id, otherCo!.id);
    await s.addJob(otherTicket, new Date(now.getTime() - 200 * MIN), {
      companyId: otherCo!.id,
      projectId: otherProj!.id,
      kind: "pre_review",
    });

    expect(await queueNow(s.db, s.companyId)).toEqual({ len: 0, oldestQueuedAt: null });
  });
});

describe("queueGrowthOverReason: stays open on overdue plateaus and closes when the backlog clears (BOS-4122)", () => {
  it("stays open across a 6-pass plateau and partial drain while oldestMin > 60, while keeping queueGrowing false", async () => {
    const s = await setup({ train: false });
    let t = new Date("2026-12-10T23:56:00Z");

    // Live BOS-4122 shape: 19 waiting checks with oldest at 84 min, plateauing [19,19,19,19,19,19].
    const jobs: Array<{ id: string }> = [];
    jobs.push(await s.addJob(await s.addTicket(), new Date(t.getTime() - 84 * MIN), { kind: "pre_review", scope: "quick" }));
    for (let i = 1; i < 19; i++) {
      jobs.push(await s.addJob(await s.addTicket(), new Date(t.getTime() - 10 * MIN), { kind: "pre_review", scope: "quick" }));
    }

    for (let i = 0; i < 6; i++) {
      await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN);
    }

    // Opening trigger is false on a flat plateau, but the closer keeps the open fault open while oldestMin > 60.
    const flat = await queueGrowing(s.db, s.companyId, t);
    expect(flat.len).toBe(19);
    expect(flat.oldestMin).toBe(90);
    expect(flat.growing).toBe(false);
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toBeNull();

    // Partial drain (19 -> 15) while the 90-min check is still queued: still open.
    for (let i = 1; i <= 4; i++) {
      await s.db.update(checkJobs).set({ state: "running", startedAt: t }).where(eq(checkJobs.id, jobs[i]!.id));
    }
    await recordQueueReading(s.db, s.companyId, t);
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toBeNull();

    // Once the overdue check starts running, remaining checks are 16 min old (<= 60): closes.
    await s.db.update(checkJobs).set({ state: "running", startedAt: t }).where(eq(checkJobs.id, jobs[0]!.id));
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toBe("the oldest waiting check has waited 16 minutes, not over 60");
  });

  it("closes when the servable queue empties even if unservable merge jobs remain", async () => {
    const s = await setup({ train: true });
    const now = new Date("2026-12-11T00:30:00Z");

    const seated = await s.addTicket();
    const waiter = await s.addTicket();
    const { train } = trainFor(s.projectId, 1);
    train.join(seated, { priority: 1, place: 1 });
    train.join(waiter, { priority: 1, place: 2 });

    // Unservable 300-min trainHeld merge stays queued, plus one overdue servable pre_review.
    await s.addJob(waiter, new Date(now.getTime() - 300 * MIN), { kind: "merge" });
    const servable = await s.addJob(await s.addTicket(), new Date(now.getTime() - 80 * MIN), { kind: "pre_review", scope: "quick" });

    expect(await queueGrowthOverReason(s.db, s.companyId, now)).toBeNull();

    // Once the servable check starts, no servable checks remain -> closes.
    await s.db.update(checkJobs).set({ state: "running", startedAt: now }).where(eq(checkJobs.id, servable.id));
    expect(await queueGrowthOverReason(s.db, s.companyId, now)).toBe("no servable checks wait in the queue");
  });
});
