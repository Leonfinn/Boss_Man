import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue } from "../src/services/check-queue.js";
import { lastLandingAt, MERGE_LINE_KIND } from "../src/services/merge-line.js";
import { resetTrains, trainFor } from "../src/services/merge-train.js";

// BOS-1504: with the merge train on, the check queue follows the train. Seated members are served in seat order, ahead of the
// background lane; a ticket still waiting for a seat doesn't take a slot; the restart seed orders by tier like admission does.
const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

async function setup(opts: { train?: boolean; slots?: number } = {}) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const mk = async (name: string, title: string) => (await db.insert(agents).values({ companyId: co!.id, name, role: "worker", agentKind: "claude", title }).returning())[0]!.id;
  const laneAgent = await mk("Lane", "Background Developer");
  const dev = await mk("Dev", "Developer");
  let n = 0;
  const q = checkQueue(db);
  if (opts.train ?? true) await q.setTrain(true);
  await q.setSlots(opts.slots ?? 4);
  const ticket = async (o: { lane?: boolean } = {}) => {
    n++;
    const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T${n}`, number: n, assigneeAgentId: o.lane ? laneAgent : dev }).returning();
    return t!.id;
  };
  const job = async (ticketId: string, o: { minutesAgo: number; kind?: "merge" | "pre_review"; scope?: "quick" | "full"; fixesMain?: boolean }) => {
    const { job } = await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId, kind: o.kind ?? "merge", scope: o.scope ?? "full", commit: `c-${ticketId}-${o.minutesAgo}`, tree: `t-${ticketId}-${o.minutesAgo}`, fixesMain: o.fixesMain, priority: 1 });
    await db.update(checkJobs).set({ queuedAt: new Date(Date.now() - o.minutesAgo * 60_000) }).where(eq(checkJobs.id, job.id));
    return job.id;
  };
  const merge = async (o: { lane?: boolean; minutesAgo: number; fixesMain?: boolean }) => {
    const id = await ticket(o);
    await job(id, o);
    return id;
  };
  const waiting = async () => (await q.list(co!.id)).rows.filter((r) => r.state === "waiting").map((r) => r.ticketId);
  // BOS-3859: these tests are about how checks follow a train of three, so the unproven cap is lifted (merge-train.test.ts has its own).
  const train = () => trainFor(p!.id, 3, undefined, 20).train;
  const state = async (ticketId: string) => (await db.select({ s: checkJobs.state }).from(checkJobs).where(eq(checkJobs.ticketId, ticketId)))[0]?.s;
  return { db, q, co: co!, projectId: p!.id, ticket, job, merge, waiting, train, state };
}

describe("check queue follows the merge train (BOS-1504)", () => {
  it("serves a seated background-lane member before a later ordinary merge outside the train", async () => {
    const s = await setup({ slots: 1 });
    const head = await s.merge({ minutesAgo: 60 });
    const lane = await s.merge({ lane: true, minutesAgo: 50 });
    const outside = await s.merge({ minutesAgo: 5 }); // e.g. a landing on the old path
    // Without a train the lane ticket sorts last (BOS-1403).
    expect(await s.waiting()).toEqual([head, outside, lane]);
    const tr = s.train();
    tr.join(head, { priority: 1, place: 1 });
    tr.join(lane, { priority: 2, place: 2 });
    expect(tr.seated(lane)).toBe(true);
    // The head's job is running: its tier still counts for the member behind it.
    const [first] = await s.q.claimNext(null, new Date(), s.co.id);
    expect(first!.ticketId).toBe(head);
    expect(await s.waiting()).toEqual([lane, outside]);
  });

  it("serves members in seat order, even when a later seat has an older job or a better tier", async () => {
    const s = await setup();
    const a = await s.merge({ lane: true, minutesAgo: 10 });
    const b = await s.merge({ minutesAgo: 30 });
    const c = await s.merge({ minutesAgo: 50 });
    const tr = s.train();
    // Seated in this order (as a restart seed or admission would have it), whatever the jobs' own keys say.
    tr.seedOrder([a, b, c]);
    for (const [id, place] of [[c, 3], [b, 2], [a, 1]] as const) tr.join(id, { priority: 1, place });
    expect(tr.seated(c)).toBe(true);
    expect(tr.seatedIds()).toEqual([a, b, c]);
    expect(await s.waiting()).toEqual([a, b, c]);
  });

  it("doesn't claim the queued merge job of a ticket waiting for a seat, and says why", async () => {
    const s = await setup();
    const member = await s.merge({ minutesAgo: 30 });
    const waiter = await s.merge({ minutesAgo: 60 }); // older: before this change it took the slot
    const tr = trainFor(s.projectId, 1).train;
    tr.join(member, { priority: 1, place: 1 });
    tr.join(waiter, { priority: 1, place: 2 });
    expect(tr.seated(member)).toBe(true);
    expect(tr.seated(waiter)).toBe(false);
    const rows = (await s.q.list(s.co.id)).rows;
    const held = rows.find((r) => r.ticketId === waiter)!;
    expect(held.position).toBeNull();
    expect(held.heldBy).toMatch(/waiting for a place in the merge queue/);
    expect(held.heldByMain).toBe(false);
    expect((await s.q.status(s.co.id)).held).toEqual([expect.objectContaining({ ticketId: waiter, heldBy: "waiting for a place in the merge queue" })]);
    const claimed = await s.q.claimNext(null, new Date(), s.co.id);
    expect(claimed.map((j) => j.ticketId)).toEqual([member]);
    // A second pump with free slots still leaves it queued: it keeps its place for when it is seated.
    expect(await s.q.claimNext(null, new Date(), s.co.id)).toEqual([]);
    expect(await s.state(waiter)).toBe("queued");
  });

  it("holds back a seeded ticket after a restart until it is seated, but not past the seed", async () => {
    const s = await setup();
    const seeded = await s.merge({ minutesAgo: 60 });
    const tr = s.train();
    tr.seedOrder([seeded]);
    expect(await s.q.claimNext(null, new Date(), s.co.id)).toEqual([]);
    tr.join(seeded, { priority: 1, place: 1 });
    expect(tr.seated(seeded)).toBe(true);
    expect((await s.q.claimNext(null, new Date(), s.co.id)).map((j) => j.ticketId)).toEqual([seeded]);
  });

  it("still serves a waiting ticket's job that fixes main, and pre-review checks", async () => {
    const s = await setup();
    const member = await s.merge({ minutesAgo: 30 });
    const fixer = await s.merge({ minutesAgo: 10, fixesMain: true });
    const other = await s.ticket();
    await s.job(other, { kind: "pre_review", scope: "quick", minutesAgo: 1 });
    const tr = trainFor(s.projectId, 1).train;
    tr.join(member, { priority: 1, place: 1 });
    tr.join(fixer, { priority: 1, place: 2 });
    expect(tr.seated(fixer)).toBe(false);
    expect(await s.waiting()).toEqual([fixer, member, other]);
  });

  // BOS-1511 row 12 (14 Nov, 21:08 onward, no restart): seated members' merge jobs are queued when they are seated, so quick
  // checks that had already waited past QUICK_AGE_MS sorted ahead of them by queue time and about 20 of them went first.
  it("serves seated members before older aged quick checks while slow checks hold the slots, with no restart", async () => {
    const s = await setup({ slots: 3 });
    const head = await s.merge({ minutesAgo: 30 });
    const quicks: string[] = [];
    for (const minutesAgo of [40, 35, 25, 20]) {
      const t = await s.ticket();
      await s.job(t, { kind: "pre_review", scope: "quick", minutesAgo });
      quicks.push(t);
    }
    const slow = await s.ticket();
    await s.job(slow, { kind: "pre_review", scope: "quick", minutesAgo: 45 });
    const m2 = await s.merge({ lane: true, minutesAgo: 2 });
    const m3 = await s.merge({ minutesAgo: 1 });
    const tr = s.train();
    tr.join(head, { priority: 1, place: 1 });
    tr.join(m2, { priority: 2, place: 2 });
    tr.join(m3, { priority: 1, place: 3 });
    expect(tr.seated(m2)).toBe(true);
    // Admission puts the background-lane ticket last (BOS-1403); its seat then counts as the head's tier.
    expect(tr.seatedIds()).toEqual([head, m3, m2]);
    // The head's merge check and a slow quick check hold two of the three slots.
    const startedAt = new Date(Date.now() - 30 * 60_000);
    for (const id of [head, slow]) await s.db.update(checkJobs).set({ state: "running", startedAt, lastOutputAt: new Date() }).where(eq(checkJobs.ticketId, id));
    expect(await s.waiting()).toEqual([m3, m2, ...quicks]);
    // One slot free, and one long-job slot left under the slots−1 reserve: the next member takes it, not the oldest quick check.
    expect((await s.q.claimNext(null, new Date(), s.co.id)).map((j) => j.ticketId)).toEqual([m3]);
    // The reserve still holds: when the next slot frees, the last member can't take it while quick checks wait.
    await s.db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.ticketId, slow));
    expect((await s.q.claimNext(null, new Date(), s.co.id)).map((j) => j.ticketId)).toEqual([quicks[0]]);
    expect(await s.state(m2)).toBe("queued");
  });

  // BOS-3743 (5 Dec, 18:00-20:30): seated members took every slot the reserve allowed, so 18 quick checks shared one slot and
  // the oldest waited 248 minutes. After QUICK_STARVE_MS a pre-review check goes before the members again.
  it("serves a quick check that has waited an hour before seated members, and a younger one after them", async () => {
    const s = await setup({ slots: 3 });
    const head = await s.merge({ minutesAgo: 90 });
    const starved = await s.ticket();
    await s.job(starved, { kind: "pre_review", scope: "quick", minutesAgo: 61 });
    const young = await s.ticket();
    await s.job(young, { kind: "pre_review", scope: "quick", minutesAgo: 59 });
    const m2 = await s.merge({ minutesAgo: 2 });
    const m3 = await s.merge({ minutesAgo: 1 });
    const tr = s.train();
    for (const [id, place] of [[head, 1], [m2, 2], [m3, 3]] as const) tr.join(id, { priority: 1, place });
    expect(tr.seated(m3)).toBe(true);
    expect(tr.seatedIds()).toEqual([head, m2, m3]);
    // The head's merge check holds one of the three slots.
    await s.db.update(checkJobs).set({ state: "running", startedAt: new Date(), lastOutputAt: new Date() }).where(eq(checkJobs.ticketId, head));
    expect(await s.waiting()).toEqual([starved, m2, m3, young]);
    // Two free slots: the hour-old quick check takes one, the next member the other (the slots−1 reserve then keeps the third).
    expect((await s.q.claimNext(null, new Date(), s.co.id)).map((j) => j.ticketId)).toEqual([starved, m2]);
    expect(await s.state(young)).toBe("queued");
  });

  // BOS-3932 replaced the DR-056 rule that an aged quick check went in queue-time order with the merges: on a one-slot machine a
  // merge check now starts first, and a quick check that has waited QUICK_STARVE_MS still goes before it (no starving).
  it("starts a merge before a 20-minute-old quick check on a one-slot machine, but not before one that waited an hour", async () => {
    const s = await setup({ slots: 1 });
    const old = await s.ticket();
    await s.job(old, { kind: "pre_review", scope: "quick", minutesAgo: 20 });
    const member = await s.merge({ minutesAgo: 2 });
    const tr = s.train();
    tr.join(member, { priority: 1, place: 1 });
    expect(tr.seated(member)).toBe(true);
    expect(await s.waiting()).toEqual([member, old]);
    const starved = await s.ticket();
    await s.job(starved, { kind: "pre_review", scope: "quick", minutesAgo: 61 });
    expect(await s.waiting()).toEqual([starved, member, old]);
    expect((await s.q.claimNext(null, new Date(), s.co.id)).map((j) => j.ticketId)).toEqual([starved]);
  });

  // BOS-3879: an urgent ticket joins at tier 0 already, so moveSeatWaiter's old retier(0) changed nothing and prioritise_merge
  // said "nothing to move". It now moves the ticket to the front of the waiting line even when it is already tier 0.
  it("moves an urgent ticket (already tier 0) waiting for a seat to the front of the waiting line", async () => {
    // Two seats, both taken, so the two waiters below (both tier 0) are not admitted.
    const s = await setup({ slots: 2 });
    const seat1 = await s.merge({ minutesAgo: 60 });
    const seat2 = await s.merge({ minutesAgo: 50 });
    const older = await s.merge({ minutesAgo: 40 });
    const urgent = await s.merge({ minutesAgo: 2 });
    await s.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, urgent));
    const tr = trainFor(s.projectId, 2, undefined, 20).train;
    tr.join(seat1, { priority: 0, place: 1 });
    tr.join(seat2, { priority: 0, place: 2 });
    // The older waiter is a fix (tier 0); urgent joined later at tier 0, so it waits behind it by join order.
    tr.join(older, { priority: 0, place: 3 });
    tr.join(urgent, { priority: 0, place: 4 });
    expect(tr.seated(seat1)).toBe(true);
    expect(tr.seated(seat2)).toBe(true);
    expect(tr.queue()).toEqual([older, urgent]);
    expect(await s.q.moveSeatWaiter(s.co.id, urgent, "The CEO", "urgent")).toBe(true);
    expect(tr.queue()).toEqual([urgent, older]);
    // A second move finds it already first.
    expect(await s.q.moveSeatWaiter(s.co.id, urgent, "The CEO", "urgent")).toBe(false);
    // A ticket not waiting for a seat cannot be moved this way.
    expect(await s.q.moveSeatWaiter(s.co.id, seat1, "The CEO", "urgent")).toBe(false);
    const log = await s.db.select().from(activity).where(eq(activity.ticketId, urgent));
    expect(log.some((a) => a.summary.includes("The CEO moved this merge to the front of the merge queue"))).toBe(true);
  });

  it("changes nothing with the switch off, or with no train in this process", async () => {
    const s = await setup({ train: false });
    const member = await s.merge({ minutesAgo: 30 });
    const waiter = await s.merge({ minutesAgo: 60 });
    const tr = trainFor(s.projectId, 1).train;
    tr.join(member, { priority: 1, place: 1 });
    tr.join(waiter, { priority: 1, place: 2 });
    tr.seated(member);
    expect(await s.waiting()).toEqual([waiter, member]);
    await s.q.setTrain(true);
    resetTrains(); // a restart: no train yet
    expect(await s.waiting()).toEqual([waiter, member]);
  });
});

describe("restart seed order (BOS-1504)", () => {
  it("orders by tier then place like admission: a background ticket queued first comes after an ordinary one; Move to front first", async () => {
    const s = await setup();
    const lane = await s.merge({ lane: true, minutesAgo: 60 });
    const ordinary = await s.merge({ minutesAgo: 30 });
    const later = await s.merge({ minutesAgo: 10 });
    expect(await s.q.liveMergeOrder(s.projectId)).toEqual([ordinary, later, lane]);
    await s.q.moveToFront(s.co.id, later, "Sam");
    expect(await s.q.liveMergeOrder(s.projectId)).toEqual([later, ordinary, lane]);
    // Ended jobs don't count.
    await s.db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.ticketId, ordinary));
    expect(await s.q.liveMergeOrder(s.projectId)).toEqual([later, lane]);
  });

  it("BOS-3192: the stall clocks' seed: the oldest live merge job's queue time, and the project's newest landing within a day", async () => {
    const s = await setup();
    expect(await s.q.liveMergeSince(s.projectId)).toBeNull();
    const old = await s.merge({ minutesAgo: 50 });
    const newer = await s.merge({ minutesAgo: 20 });
    const queuedAt = async (ticketId: string) => (await s.db.select({ at: checkJobs.queuedAt }).from(checkJobs).where(eq(checkJobs.ticketId, ticketId)))[0]!.at.getTime();
    const since = await s.q.liveMergeSince(s.projectId);
    expect(since).toBeInstanceOf(Date);
    expect(since!.getTime()).toBe(await queuedAt(old));
    // An ended job doesn't count.
    await s.db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.ticketId, old));
    expect((await s.q.liveMergeSince(s.projectId))!.getTime()).toBe(await queuedAt(newer));

    const now = new Date();
    const ago = (m: number) => new Date(now.getTime() - m * 60_000);
    expect(await lastLandingAt(s.db, s.co.id, s.projectId, now)).toBeNull();
    const [t1, t2] = [await s.ticket(), await s.ticket()];
    const [other] = await s.db.insert(projects).values({ companyId: s.co.id, name: "Other" }).returning();
    const [t3] = await s.db.insert(tickets).values({ companyId: s.co.id, projectId: other!.id, title: "Elsewhere", number: 99 }).returning();
    const row = (ticketId: string, event: string, m: number) => ({ companyId: s.co.id, ticketId, kind: MERGE_LINE_KIND, summary: event, detail: { event }, at: ago(m) });
    await s.db.insert(activity).values([row(t1, "merged", 25 * 60), row(t1, "merged", 90), row(t2, "attempt", 5), row(t3!.id, "merged", 10)]);
    // Only this project's merged rows, the newest: 90 minutes ago (the other project's 10 minutes and t2's attempt don't count).
    expect((await lastLandingAt(s.db, s.co.id, s.projectId, now))?.getTime()).toBe(ago(90).getTime());
    // Older than a day: not looked at.
    expect(await lastLandingAt(s.db, s.co.id, s.projectId, new Date(now.getTime() + 23 * 60 * 60_000))).toBeNull();
  });
});
