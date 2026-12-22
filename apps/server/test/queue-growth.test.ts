// BOS-4088: queue-growth measures only servable queued checks, excluding merge jobs withheld by the merge train
// (trainHeld) and non-fixesMain merges held by a red main, matching checkQueue.serving().
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { BACKGROUND_LANE_AGE_KEY } from "../src/services/check-gate.js";
import { checkQueue } from "../src/services/check-queue.js";
import { resetTrains, trainFor } from "../src/services/merge-train.js";
import {
  OLDEST_WAIT_MIN,
  QUEUE_SAMPLE_MIN,
  effectiveWaitStart,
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
  const addAgent = async (title: string, name = `Agent ${++seq}`, companyId = co!.id) => {
    const [a] = await db.insert(agents).values({ companyId, name, title, role: "worker", agentKind: "claude" }).returning();
    return a!.id;
  };
  const addTicket = async (
    projectId = proj!.id,
    companyId = co!.id,
    over: Partial<typeof tickets.$inferInsert> = {},
  ) => {
    seq++;
    const [t] = await db
      .insert(tickets)
      .values({ companyId, projectId, title: `Ticket ${seq}`, number: seq, ...over })
      .returning();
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
        enqueuedAt: at,
        ...over,
      })
      .returning();
    return j!;
  };
  return { db, q, companyId: co!.id, projectId: proj!.id, addAgent, addTicket, addJob };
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
      t = new Date(t.getTime() + MIN * QUEUE_SAMPLE_MIN);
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

    // 6 samples every QUEUE_SAMPLE_MIN minutes: 1, 1, 1, 2, 3, 4 servable jobs -> rising 3 samples in a row.
    let lastRec: Awaited<ReturnType<typeof recordQueueReading>> | null = null;
    for (const add of [0, 0, 0, 1, 1, 1]) {
      for (let i = 0; i < add; i++) {
        await s.addJob(await s.addTicket(), t, { kind: "pre_review", scope: "quick" });
      }
      lastRec = await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN * QUEUE_SAMPLE_MIN);
    }
    expect(lengthGrowing(lastRec!.readings)).toBe(true);
    expect(lastRec!.len).toBe(4);
    expect(lastRec!.oldestMin).toBe(95);

    const g1 = await queueGrowing(s.db, s.companyId, t);
    expect(g1).toEqual({ growing: true, len: 4, oldestMin: 100, before: 1 });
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
      t = new Date(t.getTime() + MIN * QUEUE_SAMPLE_MIN);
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
      t = new Date(t.getTime() + MIN * QUEUE_SAMPLE_MIN);
    }

    // Opening trigger is false on a flat plateau, but the closer keeps the open fault open while oldestMin > 60.
    const flat = await queueGrowing(s.db, s.companyId, t);
    expect(flat.len).toBe(19);
    expect(flat.oldestMin).toBe(114);
    expect(flat.growing).toBe(false);
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toBeNull();

    // Partial drain (19 -> 15) while the 90-min check is still queued: still open.
    for (let i = 1; i <= 4; i++) {
      await s.db.update(checkJobs).set({ state: "running", startedAt: t }).where(eq(checkJobs.id, jobs[i]!.id));
    }
    await recordQueueReading(s.db, s.companyId, t);
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toBeNull();

    // Once the overdue check starts running, remaining checks are 40 min old (<= 60): closes.
    await s.db.update(checkJobs).set({ state: "running", startedAt: t }).where(eq(checkJobs.id, jobs[0]!.id));
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toBe("the oldest waiting check has waited 40 minutes, not over 60");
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

describe("lengthGrowing: genuine sustained growth vs flat +1 blips (BOS-4116)", () => {
  const mk = (lens: number[]) =>
    lens.map((len, i) => ({ at: new Date(Date.UTC(2026, 11, 10, 19, 30 + i)).toISOString(), len }));

  it("does not fire on a flat +1 step in a small queue ([1, 1, 1, 2, 2, 2]) or at larger depth", () => {
    expect(lengthGrowing(mk([1, 1, 1, 2, 2, 2]))).toBe(false);
    expect(lengthGrowing(mk([0, 0, 0, 1, 1, 1]))).toBe(false);
    expect(lengthGrowing(mk([2, 2, 2, 3, 3, 3]))).toBe(false);
    expect(lengthGrowing(mk([19, 19, 19, 20, 20, 20]))).toBe(false);
  });

  it("does not fire on a tiny 0->1->2 blip, a flat burst, a draining burst, or fewer than 6 readings", () => {
    expect(lengthGrowing(mk([0, 0, 0, 1, 1, 2]))).toBe(false);
    expect(lengthGrowing(mk([1, 1, 1, 5, 5, 5]))).toBe(false);
    expect(lengthGrowing(mk([1, 1, 1, 4, 3, 2]))).toBe(false);
    expect(lengthGrowing(mk([1, 2, 3, 4, 5]))).toBe(false);
  });

  it("still fires on genuine sustained growth over 3 passes", () => {
    expect(lengthGrowing(mk([0, 0, 0, 1, 2, 3]))).toBe(true);
    expect(lengthGrowing(mk([1, 1, 1, 2, 3, 4]))).toBe(true);
    expect(lengthGrowing(mk([5, 6, 7, 8, 9, 10]))).toBe(true);
    expect(lengthGrowing(mk([10, 10, 11, 11, 12, 12]))).toBe(true);
    expect(lengthGrowing(mk([1, 1, 1, 2, 2, 3]))).toBe(true);
  });
});

describe("queue-growth sampling cadence (BOS-4509)", () => {
  it("does not raise on a +1/+2 arrival jitter over 5 one-minute ledger passes during a draining backlog", async () => {
    const s = await setup({ train: false });
    const t0 = new Date("2026-12-21T12:15:00Z");
    let t = t0;
    await s.addJob(await s.addTicket(), new Date(t0.getTime() - 70 * MIN), { kind: "pre_review", scope: "quick" });
    for (let i = 1; i < 17; i++) {
      await s.addJob(await s.addTicket(), new Date(t0.getTime() - 10 * MIN), { kind: "pre_review", scope: "quick" });
    }

    // [17, 17, 18, 18, 18, 19] one minute apart: this shape tripped lengthGrowing before BOS-4509.
    const jitter = [17, 17, 18, 18, 18, 19].map((len, i) => ({ at: new Date(t0.getTime() + i * MIN).toISOString(), len }));
    expect(lengthGrowing(jitter)).toBe(true);

    let lastRec: Awaited<ReturnType<typeof recordQueueReading>> | null = null;
    for (const add of [0, 0, 1, 0, 0, 1]) {
      for (let i = 0; i < add; i++) await s.addJob(await s.addTicket(), t, { kind: "pre_review", scope: "quick" });
      lastRec = await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN);
    }
    // Only the 5-minute samples are stored, so the 1-minute jitter is ignored.
    expect(lastRec!.readings.map((r) => r.len)).toEqual([17, 19]);
    expect(lengthGrowing(lastRec!.readings)).toBe(false);
    const g = await queueGrowing(s.db, s.companyId, t);
    expect(g.oldestMin).toBeGreaterThan(OLDEST_WAIT_MIN);
    expect(g.growing).toBe(false);
  });

  it("still raises on genuine sustained growth across 3 consecutive 5-minute samples over a 15-minute span", async () => {
    const s = await setup({ train: false });
    let t = new Date("2026-12-21T12:00:00Z");
    await s.addJob(await s.addTicket(), new Date(t.getTime() - 70 * MIN), { kind: "pre_review", scope: "quick" });

    // 6 samples at 0, 5, 10, 15, 20, 25 minutes: [1, 1, 1, 2, 3, 4].
    let lastRec: Awaited<ReturnType<typeof recordQueueReading>> | null = null;
    for (const add of [0, 0, 0, 1, 1, 1]) {
      for (let i = 0; i < add; i++) await s.addJob(await s.addTicket(), t, { kind: "pre_review", scope: "quick" });
      lastRec = await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN * QUEUE_SAMPLE_MIN);
    }
    expect(lastRec!.readings.map((r) => r.len)).toEqual([1, 1, 1, 2, 3, 4]);
    expect(Date.parse(lastRec!.readings[5]!.at) - Date.parse(lastRec!.readings[2]!.at)).toBe(15 * MIN);
    expect(lengthGrowing(lastRec!.readings)).toBe(true);
    const g = await queueGrowing(s.db, s.companyId, t);
    expect(g).toEqual({ growing: true, len: 4, oldestMin: 100, before: 1 });
  });
});

describe("background-lane deferral in queueNow and queueGrowing (BOS-4116)", () => {
  it("does not fire on the 10 Dec 1->2 blip with a 65-minute background-lane pre_review check", async () => {
    const s = await setup({ train: false });
    const bgDev = await s.addAgent("Background Developer", "Bg Dev");
    const ordDev = await s.addAgent("Developer", "Ordinary Dev");
    const bgTicket = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: bgDev });
    const ordTicket = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: ordDev });

    // BOS-3945 queued at 18:33Z; ledger passes run from 19:33Z to 19:38Z (60..65 min wait).
    const queuedBgAt = new Date("2026-12-10T18:33:00Z");
    await s.addJob(bgTicket, queuedBgAt, { kind: "pre_review", scope: "quick", priority: 2 });

    let t = new Date("2026-12-10T19:33:00Z");
    let lastRec: Awaited<ReturnType<typeof recordQueueReading>> | null = null;
    for (let pass = 0; pass < 6; pass++) {
      if (pass === 3) {
        // 2nd waiting check arrives at 19:36Z -> readings are [1, 1, 1, 2, 2, 2].
        await s.addJob(ordTicket, t, { kind: "pre_review", scope: "quick", priority: 1 });
      }
      lastRec = await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN * QUEUE_SAMPLE_MIN);
    }

    const at = new Date("2026-12-10T19:58:00Z");
    expect(lastRec!.readings.map((r) => r.len)).toEqual([1, 1, 1, 2, 2, 2]);
    expect(lengthGrowing(lastRec!.readings)).toBe(false);
    // Background check still counts in len, but its deferral is the 120m lane age (BOS-4463), so only the ordinary check's wait
    // counts: queued at 19:48Z, oldestMin is 10 at 19:58Z.
    expect(lastRec!.len).toBe(2);
    expect(lastRec!.oldestMin).toBe(10);

    const g = await queueGrowing(s.db, s.companyId, at);
    expect(g).toEqual({ growing: false, len: 2, oldestMin: 10, before: 1 });
  });

  it("does not let a still-yielding or recently-starved background-lane pre_review check trigger queueGrowing even during genuine growth", async () => {
    const s = await setup({ train: false });
    const bgDev = await s.addAgent("Background Developer");
    const bgTicket = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: bgDev });

    let t = new Date("2026-12-10T19:30:00Z");
    // Background pre_review queued 70 min ago -> still inside the 120m lane-age deferral (BOS-4463), so excluded from oldest.
    await s.addJob(bgTicket, new Date(t.getTime() - 70 * MIN), { kind: "pre_review", scope: "quick", priority: 2 });

    // Genuine sustained growth: [1, 1, 1, 2, 3, 4] over 5-minute samples.
    for (const add of [0, 0, 0, 1, 1, 1]) {
      for (let i = 0; i < add; i++) {
        await s.addJob(await s.addTicket(), t, { kind: "pre_review", scope: "quick" });
      }
      await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN * QUEUE_SAMPLE_MIN);
    }

    const g = await queueGrowing(s.db, s.companyId, t);
    expect(g.len).toBe(4);
    expect(g.oldestMin).toBe(15); // earliest ordinary check queued at 19:45Z; background check still deferring (120m lane age)
    expect(g.growing).toBe(false);
  });

  it("triggers queueGrowing when a background-lane pre_review check waits > 60 min past its deferral window (both default and shorter laneAgeMinutes)", async () => {
    const s = await setup({ train: false });
    const bgDev = await s.addAgent("Background Developer");
    const bgTicket = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: bgDev });

    let t = new Date("2026-12-10T20:00:00Z");
    // Default laneAge = 120m -> pre_review deferral = 120m (BOS-4463).
    // Queued 185 min ago -> 65 min past deferral at 20:00, 71 min past it by the last reading -> triggers!
    await s.addJob(bgTicket, new Date(t.getTime() - 185 * MIN), { kind: "pre_review", scope: "quick", priority: 2 });

    for (const add of [0, 0, 0, 1, 1, 1]) {
      for (let i = 0; i < add; i++) {
        await s.addJob(await s.addTicket(), t, { kind: "pre_review", scope: "quick" });
      }
      await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN * QUEUE_SAMPLE_MIN);
    }

    const gDefault = await queueGrowing(s.db, s.companyId, t);
    expect(gDefault.len).toBe(4);
    expect(gDefault.oldestMin).toBe(95); // 215 total - 120 deferral
    expect(gDefault.growing).toBe(true);

    // Custom shorter laneAge = 30m -> pre_review stops yielding at 30m, so 95m total wait = 65m post-deferral -> triggers.
    await s.db.delete(checkJobs);
    await s.db
      .insert(settings)
      .values({ key: BACKGROUND_LANE_AGE_KEY, value: 30 })
      .onConflictDoUpdate({ target: settings.key, set: { value: 30 } });
    await s.addJob(bgTicket, new Date(t.getTime() - 95 * MIN), { kind: "pre_review", scope: "quick", priority: 2 });
    const snapShort = await queueNow(s.db, s.companyId, t);
    expect(snapShort.len).toBe(1);
    expect(snapShort.oldestQueuedAt?.toISOString()).toBe(new Date(t.getTime() - 65 * MIN).toISOString());
    expect((await queueGrowing(s.db, s.companyId, t)).oldestMin).toBe(65);
  });

  it("handles background-lane merge checks across yielding, post-laneAge, and laneAge=0 (no ageing)", async () => {
    const s = await setup({ train: false });
    const bgDev = await s.addAgent("Background Developer");
    const bgTicket = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: bgDev });
    const now = new Date("2026-12-10T20:00:00Z");

    // Still inside default 120m laneAge (waited 90m): counted in len, excluded from oldestQueuedAt.
    const j = await s.addJob(bgTicket, new Date(now.getTime() - 90 * MIN), { kind: "merge", priority: 2 });
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 1, oldestQueuedAt: null });

    // 130m total (10m past 120m laneAge): wait measured from 120m mark (10m <= 60m).
    await s.db.update(checkJobs).set({ queuedAt: new Date(now.getTime() - 130 * MIN), enqueuedAt: new Date(now.getTime() - 130 * MIN) }).where(eq(checkJobs.id, j.id));
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 1, oldestQueuedAt: new Date(now.getTime() - 10 * MIN) });

    // 185m total (65m past 120m laneAge): oldestMin = 65 > 60 -> triggers once queue grows.
    await s.db.update(checkJobs).set({ queuedAt: new Date(now.getTime() - 185 * MIN), enqueuedAt: new Date(now.getTime() - 185 * MIN) }).where(eq(checkJobs.id, j.id));
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 1, oldestQueuedAt: new Date(now.getTime() - 65 * MIN) });

    // With laneAge = 0 (ageing turned off): tier-2 merge yields indefinitely (len=1, oldestQueuedAt=null),
    // whereas tier-2 pre_review still measures from QUICK_STARVE_MS (60m).
    await s.db
      .insert(settings)
      .values({ key: BACKGROUND_LANE_AGE_KEY, value: 0 })
      .onConflictDoUpdate({ target: settings.key, set: { value: 0 } });
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 1, oldestQueuedAt: null });

    const bgQuick = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: bgDev });
    await s.addJob(bgQuick, new Date(now.getTime() - 125 * MIN), { kind: "pre_review", scope: "quick", priority: 2 });
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 2, oldestQueuedAt: new Date(now.getTime() - 65 * MIN) });
  });

  it("counts ordinary checks and urgent/fixesMain/frontAt background checks immediately from queuedAt", async () => {
    const s = await setup({ train: false });
    const bgDev = await s.addAgent("Background Developer");
    const ordDev = await s.addAgent("Developer");
    const now = new Date("2026-12-10T21:00:00Z");

    // Background check waited 110m (50m post-deferral) alongside an ordinary check waited 65m -> ordinary check pins oldestMin at 65.
    const bgTicket = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: bgDev });
    const ordTicket = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: ordDev });
    const ordAt = new Date(now.getTime() - 65 * MIN);
    await s.addJob(bgTicket, new Date(now.getTime() - 110 * MIN), { kind: "pre_review", scope: "quick", priority: 2 });
    await s.addJob(ordTicket, ordAt, { kind: "pre_review", scope: "quick", priority: 1 });
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 2, oldestQueuedAt: ordAt });

    // Marking a background ticket urgent, fixesMain, or moved to front removes deferral immediately.
    await s.db.delete(checkJobs);
    const urgentBg = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: bgDev, urgent: true });
    const urgentAt = new Date(now.getTime() - 70 * MIN);
    await s.addJob(urgentBg, urgentAt, { kind: "pre_review", scope: "quick", priority: 2 });
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 1, oldestQueuedAt: urgentAt });

    await s.db.delete(checkJobs);
    const frontAt = new Date(now.getTime() - 68 * MIN);
    await s.addJob(bgTicket, frontAt, { kind: "pre_review", scope: "quick", priority: 2, frontAt: now });
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 1, oldestQueuedAt: frontAt });

    await s.db.delete(checkJobs);
    const fixMainAt = new Date(now.getTime() - 72 * MIN);
    await s.addJob(bgTicket, fixMainAt, { kind: "merge", priority: 2, fixesMain: true });
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 1, oldestQueuedAt: fixMainAt });
  });

  // BOS-4463: when a starved tier-1 and a starved tier-2 pre_review check are both queued, check-queue ranks the ordinary
  // one ahead (lift ties at 2, then tier) until the tier-2 check reaches background_lane_age_minutes.
  it("keeps a starved tier-2 pre_review check deferring behind a starved tier-1 one until the lane age", async () => {
    const s = await setup({ train: false });
    const bgDev = await s.addAgent("Background Developer");
    const ordDev = await s.addAgent("Developer");
    const bgTicket = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: bgDev });
    const ordTicket = await s.addTicket(s.projectId, s.companyId, { assigneeAgentId: ordDev });
    const now = new Date("2026-12-10T21:00:00Z");
    const bgAt = new Date(now.getTime() - 110 * MIN);
    const ordAt = new Date(now.getTime() - 70 * MIN);
    await s.addJob(bgTicket, bgAt, { kind: "pre_review", scope: "quick", priority: 2 });
    await s.addJob(ordTicket, ordAt, { kind: "pre_review", scope: "quick", priority: 1 });

    expect(effectiveWaitStart({ kind: "pre_review", enqueuedAt: bgAt, priority: 2, fixesMain: false, frontAt: null }, 120 * MIN)?.toISOString()).toBe(
      new Date(bgAt.getTime() + 120 * MIN).toISOString(),
    );
    // Default 120m lane age: the 110m background check is still deferring, so the 70m ordinary check pins the wait.
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 2, oldestQueuedAt: ordAt });

    // Lane age 30m: the background check aged 80m ago (after its 30m deferral), so it is no longer yielding and is oldest.
    await s.db.insert(settings).values({ key: BACKGROUND_LANE_AGE_KEY, value: 30 }).onConflictDoUpdate({ target: settings.key, set: { value: 30 } });
    expect(await queueNow(s.db, s.companyId, now)).toEqual({ len: 2, oldestQueuedAt: new Date(bgAt.getTime() + 30 * MIN) });
  });
});

describe("restacked merge checks measure wait from fresh enqueue (BOS-4327)", () => {
  it("uses enqueuedAt, not the earlier job's kept queuedAt, while keeping the restacked job's place in line", async () => {
    const s = await setup({ train: false });
    const a = await s.addTicket();
    const b = await s.addTicket();

    const old = await s.q.enqueue({ companyId: s.companyId, projectId: s.projectId, ticketId: a, kind: "merge", scope: "full", commit: "1".repeat(40), tree: "old-tree" });
    const earlier = new Date(Date.now() - 101 * MIN);
    await s.db.update(checkJobs).set({ queuedAt: earlier, enqueuedAt: earlier, state: "passed", endedAt: new Date() }).where(eq(checkJobs.id, old.job.id));

    const newer = await s.q.enqueue({ companyId: s.companyId, projectId: s.projectId, ticketId: b, kind: "merge", scope: "full", commit: "2".repeat(40), tree: "newer-tree" });
    const restacked = await s.q.enqueue({ companyId: s.companyId, projectId: s.projectId, ticketId: a, kind: "merge", scope: "full", commit: "3".repeat(40), tree: "restacked-tree" });
    expect(restacked.reused).toBeNull();

    // BOS-1328 place keeping is untouched: the restacked merge still goes ahead of the newer ticket's job.
    expect(restacked.job.queuedAt.getTime()).toBe(earlier.getTime());
    expect(restacked.job.queuedAt.getTime()).toBeLessThan(newer.job.queuedAt.getTime());
    // Its wait starts at this job's own enqueue, not the earlier run's kept place.
    expect(restacked.job.enqueuedAt.getTime()).toBeGreaterThan(earlier.getTime() + 60 * MIN);

    await s.db.update(checkJobs).set({ state: "cancelled", endedAt: new Date() }).where(eq(checkJobs.id, newer.job.id));
    const at = new Date(restacked.job.enqueuedAt.getTime() + 2 * MIN);
    const snap = await queueNow(s.db, s.companyId, at);
    expect(snap.len).toBe(1);
    expect(snap.oldestQueuedAt?.toISOString()).toBe(restacked.job.enqueuedAt.toISOString());

    // Same growth shape as the 16 Dec incident: 1, 1, 1, 2, 3, 4 waiting, sampled every 5 minutes.
    let t = at;
    let lastRec: Awaited<ReturnType<typeof recordQueueReading>> | null = null;
    for (const add of [0, 0, 0, 1, 1, 1]) {
      for (let i = 0; i < add; i++) await s.addJob(await s.addTicket(), t, { kind: "pre_review", scope: "quick" });
      lastRec = await recordQueueReading(s.db, s.companyId, t);
      t = new Date(t.getTime() + MIN * QUEUE_SAMPLE_MIN);
    }
    expect(lastRec!.readings.map((r) => r.len)).toEqual([1, 1, 1, 2, 3, 4]);
    expect(lengthGrowing(lastRec!.readings)).toBe(true);
    expect(lastRec!.oldestMin).toBe(27);
    const g = await queueGrowing(s.db, s.companyId, t);
    expect(g.oldestMin).toBe(32);
    expect(g.growing).toBe(false);
    expect(await queueGrowthOverReason(s.db, s.companyId, t)).toMatch(/not over 60/);
  });
});
