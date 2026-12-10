import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue } from "../src/services/check-queue.js";
import { resetTrains } from "../src/services/merge-train.js";

// BOS-3932 (7 Dec): five pre-review checks held every slot while two merge checks waited behind seven more of them, so nothing
// landed for 80+ minutes. A queued merge check now starts before any queued pre-review check, as soon as a slot frees.
const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

async function setup(slots: number) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();
  const q = checkQueue(db);
  await q.setSlots(slots);
  let n = 0;
  const ticket = async (o: { urgent?: boolean } = {}) => {
    n++;
    const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T${n}`, number: n, assigneeAgentId: dev!.id, urgent: o.urgent ?? false }).returning();
    return t!.id;
  };
  const job = async (ticketId: string, o: { minutesAgo: number; kind: "merge" | "pre_review"; scope?: "quick" | "full" }) => {
    const { job } = await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId, kind: o.kind, scope: o.scope ?? (o.kind === "merge" ? "full" : "quick"), commit: `c-${ticketId}`, tree: `t-${ticketId}`, priority: 1 });
    await db.update(checkJobs).set({ queuedAt: new Date(Date.now() - o.minutesAgo * 60_000) }).where(eq(checkJobs.id, job.id));
    return job.id;
  };
  const running = async (ticketId: string) => {
    await db.update(checkJobs).set({ state: "running", startedAt: new Date(), lastOutputAt: new Date() }).where(eq(checkJobs.ticketId, ticketId));
  };
  const finish = async (ticketId: string) => {
    await db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.ticketId, ticketId));
  };
  const waiting = async () => (await q.list(co!.id)).rows.filter((r) => r.state === "waiting").map((r) => r.ticketId);
  const state = async (ticketId: string) => (await db.select({ s: checkJobs.state }).from(checkJobs).where(eq(checkJobs.ticketId, ticketId)))[0]?.s;
  return { db, q, co: co!, ticket, job, running, finish, waiting, state };
}

describe("a queued merge check starts before any queued pre-review check (BOS-3932)", () => {
  it("starts the merge when a slot frees, though seven older pre-review checks wait ahead of it", async () => {
    const s = await setup(3);
    // The 7 Dec picture: every slot runs a pre-review check, seven more wait, and the two merge checks joined after them.
    const busy: string[] = [];
    for (const minutesAgo of [40, 38, 36]) {
      const t = await s.ticket();
      await s.job(t, { kind: "pre_review", minutesAgo });
      await s.running(t);
      busy.push(t);
    }
    const quicks: string[] = [];
    for (const minutesAgo of [35, 33, 31, 29, 27, 25, 23]) {
      const t = await s.ticket();
      await s.job(t, { kind: "pre_review", minutesAgo });
      quicks.push(t);
    }
    const m1 = await s.ticket();
    await s.job(m1, { kind: "merge", minutesAgo: 20 });
    const m2 = await s.ticket();
    await s.job(m2, { kind: "merge", minutesAgo: 10 });
    expect(await s.waiting()).toEqual([m1, m2, ...quicks]);
    // One slot frees: the first merge starts, not the oldest pre-review check. The three running checks are not touched.
    await s.finish(busy[0]!);
    expect((await s.q.claimNext(null, new Date(), s.co.id)).map((j) => j.ticketId)).toEqual([m1]);
    expect(await s.state(busy[1]!)).toBe("running");
    expect(await s.state(busy[2]!)).toBe("running");
    // Nothing is stopped by the claim: with no free slot the next claim starts nothing.
    expect(await s.q.claimNext(null, new Date(), s.co.id)).toEqual([]);
    expect(await s.state(busy[1]!)).toBe("running");
  });

  it("puts a merge ahead of an urgent or older pre-review check, but keeps a moved-to-front check first", async () => {
    const s = await setup(3);
    const old = await s.ticket();
    await s.job(old, { kind: "pre_review", minutesAgo: 30 });
    const urgent = await s.ticket({ urgent: true });
    await s.job(urgent, { kind: "pre_review", minutesAgo: 25 });
    const front = await s.ticket();
    const frontJob = await s.job(front, { kind: "pre_review", minutesAgo: 20 });
    await s.db.update(checkJobs).set({ frontAt: new Date() }).where(eq(checkJobs.id, frontJob));
    const m = await s.ticket();
    await s.job(m, { kind: "merge", minutesAgo: 5 });
    expect(await s.waiting()).toEqual([front, m, urgent, old]);
  });

  it("changes nothing when no merge check is queued: pre-review checks keep their order", async () => {
    const s = await setup(3);
    const a = await s.ticket();
    await s.job(a, { kind: "pre_review", minutesAgo: 30 });
    const b = await s.ticket();
    await s.job(b, { kind: "pre_review", minutesAgo: 20 });
    const c = await s.ticket({ urgent: true });
    await s.job(c, { kind: "pre_review", minutesAgo: 5 });
    expect(await s.waiting()).toEqual([c, a, b]);
  });

  it("still lets a pre-review check that waited an hour go first, ahead of a merge that has not waited long", async () => {
    const s = await setup(3);
    const starved = await s.ticket();
    await s.job(starved, { kind: "pre_review", minutesAgo: 61 });
    const m1 = await s.ticket();
    await s.job(m1, { kind: "merge", minutesAgo: 20 });
    const young = await s.ticket();
    await s.job(young, { kind: "pre_review", minutesAgo: 59 });
    expect(await s.waiting()).toEqual([starved, m1, young]);
  });

  // BOS-3940 (7 Dec 02:12-04:50): a pre-review backlog over an hour deep made every quick check "starved", all of them ranked above
  // every merge, and two merge checks queued at 02:12 and 02:21 waited 158 and 154 minutes while nothing landed for 3 h 20 min.
  it("starts a merge that waited half an hour before a backlog of pre-review checks that each waited over an hour", async () => {
    const s = await setup(5);
    const busy: string[] = [];
    for (const minutesAgo of [110, 105, 100, 95, 90]) {
      const t = await s.ticket();
      await s.job(t, { kind: "pre_review", minutesAgo });
      await s.running(t);
      busy.push(t);
    }
    const quicks: string[] = [];
    for (const minutesAgo of [100, 95, 90, 85, 80, 75, 70, 65]) {
      const t = await s.ticket();
      await s.job(t, { kind: "pre_review", minutesAgo });
      quicks.push(t);
    }
    const m1 = await s.ticket();
    await s.job(m1, { kind: "merge", minutesAgo: 31 });
    // Once a merge has waited, every merge goes before the starved quick checks, in the usual order (oldest first).
    const young = await s.ticket();
    await s.job(young, { kind: "merge", minutesAgo: 10 });
    expect(await s.waiting()).toEqual([m1, young, ...quicks]);
    // A slot frees: the starved merge starts, not the oldest quick check.
    await s.finish(busy[0]!);
    expect((await s.q.claimNext(null, new Date(), s.co.id)).map((j) => j.ticketId)).toEqual([m1]);
  });

  it("on a one-slot machine a starved quick check still goes first, so merges and quick checks take turns", async () => {
    const s = await setup(1);
    const starved = await s.ticket();
    await s.job(starved, { kind: "pre_review", minutesAgo: 70 });
    const m1 = await s.ticket();
    await s.job(m1, { kind: "merge", minutesAgo: 45 });
    expect(await s.waiting()).toEqual([starved, m1]);
  });

  it("a merge that fixes main, or holds the landing turn, still goes before a starved merge", async () => {
    const s = await setup(3);
    const starvedMerge = await s.ticket();
    await s.job(starvedMerge, { kind: "merge", minutesAgo: 45 });
    const fix = await s.ticket();
    const fixId = await s.job(fix, { kind: "merge", minutesAgo: 1 });
    await s.db.update(checkJobs).set({ fixesMain: true }).where(eq(checkJobs.id, fixId));
    expect(await s.waiting()).toEqual([fix, starvedMerge]);
  });

  it("counts the idle check slots: capacity less running jobs less the checks a slot could start now", async () => {
    const s = await setup(5);
    expect(await s.q.spareSlots(s.co.id, 5)).toBe(5);
    const a = await s.ticket();
    await s.job(a, { kind: "pre_review", minutesAgo: 5 });
    await s.running(a);
    expect(await s.q.spareSlots(s.co.id, 5)).toBe(4);
    const b = await s.ticket();
    await s.job(b, { kind: "pre_review", minutesAgo: 3 });
    expect(await s.q.spareSlots(s.co.id, 5)).toBe(3);
    // Never below zero, even when more checks wait than there are free slots.
    for (let i = 0; i < 6; i++) await s.job(await s.ticket(), { kind: "pre_review", minutesAgo: 1 });
    expect(await s.q.spareSlots(s.co.id, 5)).toBe(0);
  });

  it("keeps the last slot for a quick check: merges take at most slots−1, then a quick check starts", async () => {
    const s = await setup(3);
    const m1 = await s.ticket();
    await s.job(m1, { kind: "merge", minutesAgo: 50 });
    const m2 = await s.ticket();
    await s.job(m2, { kind: "merge", minutesAgo: 40 });
    const m3 = await s.ticket();
    await s.job(m3, { kind: "merge", minutesAgo: 30 });
    const quick = await s.ticket();
    await s.job(quick, { kind: "pre_review", minutesAgo: 15 });
    expect(await s.waiting()).toEqual([m1, m2, m3, quick]);
    expect((await s.q.claimNext(null, new Date(), s.co.id)).map((j) => j.ticketId)).toEqual([m1, m2, quick]);
    expect(await s.state(m3)).toBe("queued");
  });
});
