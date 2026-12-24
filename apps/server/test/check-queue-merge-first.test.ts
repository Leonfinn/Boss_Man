import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue } from "../src/services/check-queue.js";
import { GATE_RERUN_MARK } from "../src/services/ci-flake.js";
import { landingTurns } from "../src/services/landing-turn.js";
import { MAIN_RERUN_MARK } from "../src/services/main-rerun.js";
import { resetTrains, trainFor } from "../src/services/merge-train.js";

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
  const job = async (ticketId: string, o: { minutesAgo: number; kind: "merge" | "pre_review"; scope?: "quick" | "full"; fixesMain?: boolean; command?: string }) => {
    const { job } = await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId, kind: o.kind, scope: o.scope ?? (o.kind === "merge" ? "full" : "quick"), commit: `c-${ticketId}`, tree: `t-${ticketId}`, fixesMain: o.fixesMain, command: o.command, priority: 1 });
    await db.update(checkJobs).set({ queuedAt: new Date(Date.now() - o.minutesAgo * 60_000) }).where(eq(checkJobs.id, job.id));
    return job.id;
  };
  const running = async (ticketId: string) => {
    await db.update(checkJobs).set({ state: "running", startedAt: new Date(), lastOutputAt: new Date() }).where(eq(checkJobs.ticketId, ticketId));
  };
  const finish = async (ticketId: string) => {
    await db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.ticketId, ticketId));
  };
  const waiting = async () => (await q.list(co!.id)).rows.filter((r) => r.state === "waiting" && r.position !== null).map((r) => r.ticketId);
  const state = async (ticketId: string) => (await db.select({ s: checkJobs.state }).from(checkJobs).where(eq(checkJobs.ticketId, ticketId)))[0]?.s;
  return { db, q, co: co!, projectId: p!.id, ticket, job, running, finish, waiting, state };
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

  it("puts a merge ahead of an older ordinary pre-review check, while a moved-to-front or urgent pre-review check goes first (BOS-4518)", async () => {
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
    expect(await s.waiting()).toEqual([front, urgent, m, old]);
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

  it("counts the idle check slots: capacity less running jobs less the checks a slot could start now, less the kept quick slot (BOS-4581)", async () => {
    const s = await setup(5);
    // One of the 5 slots is kept open for incoming quick checks, so it is not spare capacity for merges.
    expect(await s.q.spareSlots(s.co.id, 5)).toBe(4);
    const a = await s.ticket();
    await s.job(a, { kind: "pre_review", minutesAgo: 5 });
    await s.running(a);
    expect(await s.q.spareSlots(s.co.id, 5)).toBe(3);
    const b = await s.ticket();
    await s.job(b, { kind: "pre_review", minutesAgo: 3 });
    expect(await s.q.spareSlots(s.co.id, 5)).toBe(2);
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

  // BOS-4083 (10 Dec): explicit Move to front (frontAt via moveToFront / prioritise_merge) must outrank >= QUICK_STARVE_MS
  // starved pre-review checks on 1, 3 and 5 slots, while staying below fixesMain, isMainRerun, landing turn and isGateRerun.
  for (const slots of [1, 3, 5]) {
    it(`ranks a moved-to-front merge or quick check ahead of starved pre-review checks on a ${slots}-slot machine (BOS-4083)`, async () => {
      const s = await setup(slots);
      const starved1 = await s.ticket();
      await s.job(starved1, { kind: "pre_review", minutesAgo: 90 });
      const starved2 = await s.ticket();
      await s.job(starved2, { kind: "pre_review", minutesAgo: 70 });
      const urgentMerge = await s.ticket({ urgent: true });
      await s.job(urgentMerge, { kind: "merge", minutesAgo: 5 });
      const freshQuick = await s.ticket();
      await s.job(freshQuick, { kind: "pre_review", minutesAgo: 2 });

      // Before Move to front, starved pre-review checks go ahead of the fresh (< MERGE_STARVE_MS) merge.
      expect(await s.waiting()).toEqual([starved1, starved2, urgentMerge, freshQuick]);

      // Move the urgent merge to front: it jumps ahead of the starved pre-review checks.
      const t1 = new Date();
      expect(await s.q.moveToFront(s.co.id, urgentMerge, "CEO", "Fixes live")).not.toBeNull();
      expect(await s.waiting()).toEqual([urgentMerge, starved1, starved2, freshQuick]);

      // Move the fresh quick check to front after it: latest move goes first, still ahead of the starved pre-review checks.
      expect(await s.q.moveToFront(s.co.id, freshQuick, "Owner", "needed now", new Date(t1.getTime() + 1_000))).not.toBeNull();
      expect(await s.waiting()).toEqual([freshQuick, urgentMerge, starved1, starved2]);

      // Claiming starts the moved-to-front job first.
      const claimed = await s.q.claimNext(null, new Date(t1.getTime() + 2_000), s.co.id);
      expect(claimed[0]!.ticketId).toBe(freshQuick);
    });

    it(`keeps fixesMain, isMainRerun, landing turn and isGateRerun ahead of a moved-to-front check, and the moved check ahead of starved pre-review checks on a ${slots}-slot machine (BOS-4083)`, async () => {
      const s = await setup(slots);
      const starved = await s.ticket();
      await s.job(starved, { kind: "pre_review", minutesAgo: 95 });
      const moved = await s.ticket();
      await s.job(moved, { kind: "merge", minutesAgo: 5 });
      await s.q.moveToFront(s.co.id, moved, "CEO", "urgent");
      const gateRerun = await s.ticket();
      await s.job(gateRerun, { kind: "merge", minutesAgo: 1, command: `${GATE_RERUN_MARK}\npnpm test` });
      const turnHolder = await s.ticket();
      await s.job(turnHolder, { kind: "merge", minutesAgo: 1 });
      const mainRerun = await s.ticket();
      await s.job(mainRerun, { kind: "pre_review", minutesAgo: 1, command: `${MAIN_RERUN_MARK}\npnpm test` });
      const fix = await s.ticket();
      await s.job(fix, { kind: "merge", minutesAgo: 1, fixesMain: true });

      try {
        landingTurns.rebuilt(s.projectId, turnHolder, 25 * 60_000);
        landingTurns.rebuilt(s.projectId, turnHolder, 25 * 60_000);
        expect(await s.waiting()).toEqual([fix, mainRerun, turnHolder, gateRerun, moved, starved]);
      } finally {
        landingTurns.done(s.projectId, turnHolder);
      }
    });
  }

  // BOS-4518: adding urgent pre-review checks to the starved lift bucket must keep every existing merge-starvation protection ahead of them.
  // BOS-3955: ordering rule checked at 1, 3 and 5 slots.
  for (const slots of [1, 3, 5]) {
    it(`keeps fixesMain, main/gate reruns, landing turn, Move to front and late merges ahead of an urgent pre-review check (BOS-4518, ${slots} slots)`, async () => {
      const s = await setup(slots);
      // On 1 slot the late merge takes its turn after a pre-review check ran; seed one that has just started.
      const seen = await s.ticket();
      const seenId = await s.job(seen, { kind: "pre_review", minutesAgo: 120 });
      await s.db.update(checkJobs).set({ state: "passed", startedAt: new Date(Date.now() - 5 * 60_000), endedAt: new Date(Date.now() - 60_000) }).where(eq(checkJobs.id, seenId));
      const urgent = await s.ticket({ urgent: true });
      await s.job(urgent, { kind: "pre_review", minutesAgo: 1 });
      const starved = await s.ticket();
      await s.job(starved, { kind: "pre_review", minutesAgo: 90 });
      const moved = await s.ticket();
      await s.job(moved, { kind: "merge", minutesAgo: 5 });
      await s.q.moveToFront(s.co.id, moved, "CEO", "urgent");
      const gateRerun = await s.ticket();
      await s.job(gateRerun, { kind: "merge", minutesAgo: 1, command: `${GATE_RERUN_MARK}\npnpm test` });
      const turnHolder = await s.ticket();
      await s.job(turnHolder, { kind: "merge", minutesAgo: 1 });
      const mainRerun = await s.ticket();
      await s.job(mainRerun, { kind: "pre_review", minutesAgo: 1, command: `${MAIN_RERUN_MARK}\npnpm test` });
      const fix = await s.ticket();
      await s.job(fix, { kind: "merge", minutesAgo: 1, fixesMain: true });
      const lateMerge = await s.ticket();
      await s.job(lateMerge, { kind: "merge", minutesAgo: 35 });

      try {
        landingTurns.rebuilt(s.projectId, turnHolder, 25 * 60_000);
        landingTurns.rebuilt(s.projectId, turnHolder, 25 * 60_000);
        expect(await s.waiting()).toEqual([fix, mainRerun, turnHolder, gateRerun, moved, lateMerge, urgent, starved]);
      } finally {
        landingTurns.done(s.projectId, turnHolder);
      }
    });
  }

  // BOS-4083 / BOS-3955: server restart partway through 1-slot alternation preserves turn order from the database
  // (no in-memory alternation counter is lost) and keeps explicit Move to front ahead of starved pre-review checks.
  it("survives a server restart (fresh checkQueue instance) partway through 1-slot alternation (BOS-4083 / BOS-3955)", async () => {
    const s = await setup(1);
    const baseMs = Date.now();
    const at = (deltaMin: number) => new Date(baseMs + deltaMin * 60_000);

    const doneQuick = await s.ticket();
    const doneQuickId = await s.job(doneQuick, { kind: "pre_review", minutesAgo: 120 });
    await s.db.update(checkJobs).set({ state: "passed", startedAt: at(-10), endedAt: at(-2) }).where(eq(checkJobs.id, doneQuickId));

    const m1 = await s.ticket();
    await s.job(m1, { kind: "merge", minutesAgo: 90 });
    const m2 = await s.ticket();
    await s.job(m2, { kind: "merge", minutesAgo: 60 });
    const q1 = await s.ticket();
    await s.job(q1, { kind: "pre_review", minutesAgo: 100 });
    const q2 = await s.ticket();
    await s.job(q2, { kind: "pre_review", minutesAgo: 80 });

    // Server restarts right after the pre-review check finished: fresh checkQueue(db) must still give the turn to m1.
    resetTrains();
    const afterRestart1 = checkQueue(s.db);
    const [claim1] = await afterRestart1.claimNext(null, at(1), s.co.id);
    expect(claim1!.ticketId).toBe(m1);
    await afterRestart1.complete(claim1!.id, { runnerId: null, commit: claim1!.commit, exitCode: 0, logTail: "ok" }, at(9));

    // Server restarts again right after m1 finished: fresh checkQueue(db) must hand the turn back to starved q1.
    resetTrains();
    const afterRestart2 = checkQueue(s.db);
    const [claim2] = await afterRestart2.claimNext(null, at(11), s.co.id);
    expect(claim2!.ticketId).toBe(q1);
    await afterRestart2.complete(claim2!.id, { runnerId: null, commit: claim2!.commit, exitCode: 0, logTail: "ok" }, at(19));

    // Server restarts a third time after q1 finished: fresh checkQueue(db) alternates back to m2.
    resetTrains();
    const afterRestart3 = checkQueue(s.db);
    const [claim3] = await afterRestart3.claimNext(null, at(21), s.co.id);
    expect(claim3!.ticketId).toBe(m2);
    await afterRestart3.complete(claim3!.id, { runnerId: null, commit: claim3!.commit, exitCode: 0, logTail: "ok" }, at(29));

    // Explicit Move to front on a fresh merge also survives a restart ahead of starved q2.
    const movedMerge = await s.ticket();
    await afterRestart3.enqueue({ companyId: s.co.id, projectId: s.projectId, ticketId: movedMerge, kind: "merge", scope: "full", commit: "c-moved", tree: "t-moved", priority: 1 });
    await afterRestart3.moveToFront(s.co.id, movedMerge, "CEO", "Fixes live", at(30));

    resetTrains();
    const afterRestart4 = checkQueue(s.db);
    const [claim4] = await afterRestart4.claimNext(null, at(31), s.co.id);
    expect(claim4!.ticketId).toBe(movedMerge);
  });

  // BOS-3955: explicit named regression tests for each earlier check-queue rule touched by BOS-4083 across 1, 3 and 5 slots.
  describe("earlier check-queue rules preserved across 1, 3 and 5 slots (BOS-3955)", () => {
    for (const slots of [1, 3, 5]) {
      it(`BOS-3743 (${slots} slots): a pre-review check aged >= 60 min ranks above a young merge, while a 59-min pre-review stays below`, async () => {
        const s = await setup(slots);
        const starved = await s.ticket();
        await s.job(starved, { kind: "pre_review", minutesAgo: 61 });
        const merge = await s.ticket();
        await s.job(merge, { kind: "merge", minutesAgo: 15 });
        const young = await s.ticket();
        await s.job(young, { kind: "pre_review", minutesAgo: 59 });
        expect(await s.waiting()).toEqual([starved, merge, young]);
      });

      it(`BOS-3932 / BOS-4518 (${slots} slots): a queued merge starts ahead of older non-urgent pre-review checks, while an urgent pre-review check goes first`, async () => {
        const s = await setup(slots);
        const oldQuick = await s.ticket();
        await s.job(oldQuick, { kind: "pre_review", minutesAgo: 45 });
        const urgentQuick = await s.ticket({ urgent: true });
        await s.job(urgentQuick, { kind: "pre_review", minutesAgo: 30 });
        const merge = await s.ticket();
        await s.job(merge, { kind: "merge", minutesAgo: 5 });
        expect(await s.waiting()).toEqual([urgentQuick, merge, oldQuick]);
      });

      it(`BOS-3940 (${slots} slots): >= 30 min merge lifts ahead of >= 60 min starved pre-review checks on multi-slot machines (and alternates on 1 slot)`, async () => {
        const s = await setup(slots);
        const starved = await s.ticket();
        await s.job(starved, { kind: "pre_review", minutesAgo: 80 });
        const lateMerge = await s.ticket();
        await s.job(lateMerge, { kind: "merge", minutesAgo: 35 });
        const youngMerge = await s.ticket();
        await s.job(youngMerge, { kind: "merge", minutesAgo: 5 });

        if (slots >= 2) {
          // Multi-slot: late merge lifts all merges ahead of starved pre-review checks; slots-1 reserve keeps a slot for quick checks.
          expect(await s.waiting()).toEqual([lateMerge, youngMerge, starved]);
        } else {
          // 1-slot: before a pre-review check runs, starved quick check takes its turn first; once a pre-review check starts, late merge goes next.
          expect(await s.waiting()).toEqual([starved, lateMerge, youngMerge]);
          const [c1] = await s.q.claimNext(null, new Date(), s.co.id);
          expect(c1!.ticketId).toBe(starved);
          await s.q.complete(c1!.id, { runnerId: null, commit: c1!.commit, exitCode: 0, logTail: "ok" });
          const starved2 = await s.ticket();
          await s.job(starved2, { kind: "pre_review", minutesAgo: 75 });
          expect(await s.waiting()).toEqual([lateMerge, youngMerge, starved2]);
        }
      });

      it(`BOS-2453 (${slots} slots): a background-lane gate flake re-run outranks frontAt, starved pre-review and merges, and still pauses on a red main`, async () => {
        const s = await setup(slots);
        const starved = await s.ticket();
        await s.job(starved, { kind: "pre_review", minutesAgo: 90 });
        const moved = await s.ticket();
        await s.job(moved, { kind: "merge", minutesAgo: 5 });
        await s.q.moveToFront(s.co.id, moved, "CEO", "urgent");
        const gateRerun = await s.ticket();
        await s.q.enqueue({ companyId: s.co.id, projectId: s.projectId, ticketId: gateRerun, kind: "merge", scope: "quick", commit: "c-gr", tree: "t-gr", command: `${GATE_RERUN_MARK}\npnpm test`, priority: 2 });

        expect(await s.waiting()).toEqual([gateRerun, moved, starved]);

        // Red main still holds the gate flake re-run (like any non-fixesMain merge).
        await s.q.setMainState(s.projectId, "red", "bad-commit");
        expect(await s.waiting()).toEqual([starved]);
        const redRows = (await s.q.list(s.co.id)).rows;
        expect(redRows.find((r) => r.ticketId === gateRerun)?.heldByMain).toBe(true);
        expect(redRows.find((r) => r.ticketId === moved)?.heldByMain).toBe(true);
      });

      it(`BOS-3567 (${slots} slots): a main-tip suspect re-run ranks below only fixesMain and still runs while main is red`, async () => {
        const s = await setup(slots);
        const starved = await s.ticket();
        await s.job(starved, { kind: "pre_review", minutesAgo: 90 });
        const moved = await s.ticket();
        await s.job(moved, { kind: "merge", minutesAgo: 5 });
        await s.q.moveToFront(s.co.id, moved, "CEO", "urgent");
        const gateRerun = await s.ticket();
        await s.job(gateRerun, { kind: "merge", minutesAgo: 1, command: `${GATE_RERUN_MARK}\npnpm test` });
        const mainRerun = await s.ticket();
        await s.job(mainRerun, { kind: "pre_review", minutesAgo: 1, command: `${MAIN_RERUN_MARK}\npnpm test` });
        const fix = await s.ticket();
        await s.job(fix, { kind: "merge", minutesAgo: 1, fixesMain: true });

        expect(await s.waiting()).toEqual([fix, mainRerun, gateRerun, moved, starved]);

        // Even while main is red, mainRerun stays servable right behind fixesMain.
        await s.q.setMainState(s.projectId, "red", "bad-commit");
        expect(await s.waiting()).toEqual([fix, mainRerun, starved]);
        const redRows = (await s.q.list(s.co.id)).rows;
        expect(redRows.find((r) => r.ticketId === gateRerun)?.heldByMain).toBe(true);
        expect(redRows.find((r) => r.ticketId === moved)?.heldByMain).toBe(true);
      });

      it(`BOS-1504 / BOS-1511 train-seat rule (${slots} slots): unseated merges are withheld, seated members stay in seat order, and frontAt lifts the seated block above starved quick checks`, async () => {
        const s = await setup(slots);
        await s.q.setTrain(true);

        // Second project with no merge train, so we can observe trainFirst (lift = 1) vs !trainFirst (lift = 0).
        const [otherProj] = await s.db.insert(projects).values({ companyId: s.co.id, name: "Other" }).returning();
        const [otherTicket] = await s.db.insert(tickets).values({ companyId: s.co.id, projectId: otherProj!.id, title: "OtherM", number: 999 }).returning();
        const { job: otherJob } = await s.q.enqueue({ companyId: s.co.id, projectId: otherProj!.id, ticketId: otherTicket!.id, kind: "merge", scope: "full", commit: "c-other", tree: "t-other", priority: 1 });
        await s.db.update(checkJobs).set({ queuedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(checkJobs.id, otherJob.id));

        const m1 = await s.ticket();
        await s.job(m1, { kind: "merge", minutesAgo: 2 });
        const m2 = await s.ticket();
        await s.job(m2, { kind: "merge", minutesAgo: 1 });
        const withheld = await s.ticket();
        await s.job(withheld, { kind: "merge", minutesAgo: 25 });

        const tr = trainFor(s.projectId, 2).train;
        tr.join(m1, { priority: 1, place: 1 });
        tr.join(m2, { priority: 1, place: 2 });
        tr.join(withheld, { priority: 1, place: 3 });
        expect(tr.seated(m1)).toBe(true);
        expect(tr.seated(m2)).toBe(true);
        expect(tr.seated(withheld)).toBe(false);

        const starved = await s.ticket();
        await s.job(starved, { kind: "pre_review", minutesAgo: 70 });

        // Unseated merge is always withheld; starved quick check ranks above seated members when no merge is late.
        expect((await s.q.list(s.co.id)).rows.find((r) => r.ticketId === withheld)?.heldBySeat).toBe(true);
        if (slots >= 2) {
          // Multi-slot (trainFirst = true): seated members (lift = 1) outrank the older unseated project's merge (lift = 0).
          expect(await s.waiting()).toEqual([starved, m1, m2, otherTicket!.id]);
        } else {
          // 1-slot (trainFirst = false): seated members do not get lift = 1, so the older other-project merge stays ahead of them.
          expect(await s.waiting()).toEqual([starved, otherTicket!.id, m1, m2]);
        }

        // Moving seat 2 to front lifts the whole seated block in seat order [m1, m2] ahead of the starved quick check.
        await s.q.moveToFront(s.co.id, m2, "CEO", "urgent train");
        expect(await s.waiting()).toEqual([m1, m2, starved, otherTicket!.id]);
      });
    }
  });

  // BOS-4083 (10 Dec 02:03-03:26 UTC): on a 1-slot runner with 4 merges aged 101-207 min and 10+ pre-review checks aged
  // >= QUICK_STARVE_MS, quick checks ran back-to-back and starved every merge indefinitely. Once both sides are past their
  // starvation thresholds, a 1-slot runner alternates turns so merges land and quick checks still make progress.
  it("alternates late merges and starved pre-review checks on a 1-slot runner (10 Dec backlog, BOS-4083)", async () => {
    const s = await setup(1);
    const baseMs = Date.now();
    const at = (deltaMin: number) => new Date(baseMs + deltaMin * 60_000);

    // One pre-review quick check is currently running on the 1-slot runner.
    const runningQuick = await s.ticket();
    const runningQuickId = await s.job(runningQuick, { kind: "pre_review", minutesAgo: 120 });
    await s.db.update(checkJobs).set({ state: "running", startedAt: at(-5), lastOutputAt: at(-1) }).where(eq(checkJobs.id, runningQuickId));

    // Four merges queued 101-207 minutes ago (matching 10 Dec: BOS-4030, BOS-4045, BOS-3603, BOS-4060).
    const merges: string[] = [];
    for (const minutesAgo of [207, 169, 168, 101]) {
      const t = await s.ticket();
      await s.job(t, { kind: "merge", minutesAgo });
      merges.push(t);
    }
    // Six pre-review checks already aged past QUICK_STARVE_MS (60 min).
    const quicks: string[] = [];
    for (const minutesAgo of [100, 95, 90, 85, 80, 75]) {
      const t = await s.ticket();
      await s.job(t, { kind: "pre_review", minutesAgo });
      quicks.push(t);
    }

    // While the quick check is running, the oldest late merge is already shown first in the queue.
    expect((await s.q.list(s.co.id, at(0))).rows.filter((r) => r.state === "waiting")[0]!.ticketId).toBe(merges[0]);

    // Finish the running quick check and step through 7 consecutive claims on the 1-slot runner.
    await s.q.complete(runningQuickId, { runnerId: null, commit: `c-${runningQuick}`, exitCode: 0, logTail: "ok" }, at(0));

    const startedOrder: string[] = [];
    for (let step = 0; step < 7; step++) {
      const startAt = at(step * 10 + 1);
      const claimed = await s.q.claimNext(null, startAt, s.co.id);
      expect(claimed).toHaveLength(1);
      const job = claimed[0]!;
      startedOrder.push(job.ticketId);
      await s.q.complete(job.id, { runnerId: null, commit: job.commit, exitCode: 0, logTail: "ok" }, at(step * 10 + 9));
    }

    // Strict alternation: merge, quick, merge, quick, merge, quick, merge — neither merges nor quick checks starve.
    expect(startedOrder).toEqual([merges[0], quicks[0], merges[1], quicks[1], merges[2], quicks[2], merges[3]]);
  });

  it("on a 1-slot runner after a quick check, does not let a young merge (< MERGE_STARVE_MS) cut ahead of starved quick checks (BOS-4083)", async () => {
    const s = await setup(1);
    const doneQuick = await s.ticket();
    const doneQuickId = await s.job(doneQuick, { kind: "pre_review", minutesAgo: 80 });
    await s.db.update(checkJobs).set({ state: "passed", startedAt: new Date(Date.now() - 10 * 60_000), endedAt: new Date(Date.now() - 1 * 60_000) }).where(eq(checkJobs.id, doneQuickId));

    const starved = await s.ticket();
    await s.job(starved, { kind: "pre_review", minutesAgo: 70 });
    const youngMerge = await s.ticket();
    await s.job(youngMerge, { kind: "merge", minutesAgo: 10 });

    expect(await s.waiting()).toEqual([starved, youngMerge]);
    expect((await s.q.claimNext(null, new Date(), s.co.id)).map((j) => j.ticketId)).toEqual([starved]);
  });

  // BOS-4518 / BOS-3955: on 1 slot an urgent pre-review check must not break a late merge's alternating turn, even when it is
  // the only pre-review check waiting (it is not starved yet). After the merge runs, the pre-review turn returns to it.
  it("on a 1-slot machine an urgent pre-review check does not break a late merge's turn (BOS-4518 / BOS-4083)", async () => {
    const s = await setup(1);
    const baseMs = Date.now();
    const at = (deltaMin: number) => new Date(baseMs + deltaMin * 60_000);
    const doneQuick = await s.ticket();
    const doneQuickId = await s.job(doneQuick, { kind: "pre_review", minutesAgo: 100 });
    await s.db.update(checkJobs).set({ state: "passed", startedAt: at(-10), endedAt: at(-2) }).where(eq(checkJobs.id, doneQuickId));
    const lateMerge = await s.ticket();
    await s.job(lateMerge, { kind: "merge", minutesAgo: 35 });
    const urgent = await s.ticket({ urgent: true });
    await s.job(urgent, { kind: "pre_review", minutesAgo: 1 });

    // A pre-review check has just finished: it is the late merge's turn, so the urgent check waits.
    expect(await s.waiting()).toEqual([lateMerge, urgent]);
    const [claim1] = await s.q.claimNext(null, at(1), s.co.id);
    expect(claim1!.ticketId).toBe(lateMerge);
    await s.q.complete(claim1!.id, { runnerId: null, commit: claim1!.commit, exitCode: 0, logTail: "ok" }, at(9));
    // After the merge ran, the pre-review turn comes back and the urgent check starts before its own starvation threshold.
    const [claim2] = await s.q.claimNext(null, at(10), s.co.id);
    expect(claim2!.ticketId).toBe(urgent);
  });

  // BOS-4518 / BOS-3955: a fresh checkQueue instance (server restart) partway through with an urgent pre-review check and a
  // young merge both queued gives the same order, at 1, 3 and 5 slots: urgent then the starved check, the young merge, and the
  // ordinary check.
  for (const slots of [1, 3, 5]) {
    it(`keeps the urgent pre-review check ahead of a young merge across a server restart (BOS-4518 / BOS-3955, ${slots} slots)`, async () => {
      const s = await setup(slots);
      const urgent = await s.ticket({ urgent: true });
      await s.job(urgent, { kind: "pre_review", minutesAgo: 1 });
      const merge = await s.ticket();
      await s.job(merge, { kind: "merge", minutesAgo: 5 });
      const ordinary = await s.ticket();
      await s.job(ordinary, { kind: "pre_review", minutesAgo: 3 });
      const starved = await s.ticket();
      await s.job(starved, { kind: "pre_review", minutesAgo: 90 });
      const before = [urgent, starved, merge, ordinary];
      expect(await s.waiting()).toEqual(before);
      resetTrains();
      const fresh = checkQueue(s.db);
      const after = (await fresh.list(s.co.id)).rows.filter((r) => r.state === "waiting" && r.position !== null).map((r) => r.ticketId);
      expect(after).toEqual(before);
    });
  }
});
