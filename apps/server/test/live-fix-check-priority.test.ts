// BOS-4234: live-fault (fixesLive) tickets' quick pre-review checks join the moved-to-front group by themselves
// (when set by a trusted role and while no merge has waited MERGE_STARVE_MS), and prioritise_merge or setting fixesLive
// books the CEO a one-shot wake for the end of that ticket's next check.
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite, type Db } from "../src/db/client.js";
import { agents, checkJobLogs, checkJobs, checkWorkers, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { checkQueue, MERGE_STARVE_MS, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { checkDispatcher } from "../src/services/check-dispatcher.js";
import {
  bookCeoCheckWatch,
  hasCeoCheckWatch,
  LIVE_CHECK_RESULT_WAKE,
  setLiveFixTrusted,
  trustedLiveFixTicketIds,
} from "../src/services/ceo-check-watch.js";
import { workService } from "../src/services/work.js";
import { moveTicket } from "../src/services/ticket-moves.js";
import { recordTicketMerge } from "../src/services/ticket-merges.js";
import { GATE_RERUN_MARK } from "../src/services/ci-flake.js";
import { landingTurns } from "../src/services/landing-turn.js";
import { resetTrains, trainFor } from "../src/services/merge-train.js";
import { registerDecisionTools } from "../src/mcp-decisions.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

function reviewToolHandler(db: Db, scope: { companyId: string; agentId: string }) {
  const handlers = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>();
  const fakeServer = {
    registerTool: (name: string, _cfg: unknown, handler: (input: Record<string, unknown>) => Promise<unknown>) => void handlers.set(name, handler),
  };
  registerDecisionTools(fakeServer as never, db, {} as never, { ...scope, runId: randomUUID() } as never, () => undefined);
  return handlers.get("review")!;
}

async function setup() {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}`, ticketPrefix: "BOS" }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [ceo] = await db.insert(agents).values({ companyId: co!.id, name: "CEO", role: "ceo", agentKind: "claude", title: "CEO" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Senior Developer" }).returning();
  const [bg] = await db.insert(agents).values({ companyId: co!.id, name: "Bg", role: "worker", agentKind: "claude", title: "Background Developer" }).returning();
  const [runner] = await db.insert(runners).values({ companyId: co!.id, tokenHash: `h-${Math.random()}` }).returning();
  const q = checkQueue(db);
  let n = 0;

  const addTicket = async (opts: { urgent?: boolean; fixesLive?: string | null; trusted?: boolean; noCode?: boolean; assigneeAgentId?: string | null; companyId?: string; projectId?: string } = {}) => {
    n++;
    const [t] = await db
      .insert(tickets)
      .values({
        companyId: opts.companyId ?? co!.id,
        projectId: opts.projectId ?? p!.id,
        title: `Ticket ${n}`,
        number: n,
        urgent: opts.urgent ?? false,
        noCode: opts.noCode ?? false,
        fixesLive: opts.fixesLive ?? null,
        assigneeAgentId: opts.assigneeAgentId ?? dev!.id,
      })
      .returning();
    if (opts.fixesLive?.trim() && opts.trusted !== false) {
      await setLiveFixTrusted(db, t!.id, "ceo");
    }
    return t!;
  };

  const enqueue = async (
    ticketId: string,
    opts: { kind: "merge" | "pre_review"; scope?: "quick" | "full"; minutesAgo: number; fixesMain?: boolean; command?: string; requestedBy?: string | null; companyId?: string; projectId?: string },
  ) => {
    n++;
    const { job } = await q.enqueue({
      companyId: opts.companyId ?? co!.id,
      projectId: opts.projectId ?? p!.id,
      ticketId,
      kind: opts.kind,
      scope: opts.scope ?? (opts.kind === "merge" ? "full" : "quick"),
      commit: `c${n}`,
      tree: `t${n}`,
      fixesMain: opts.fixesMain,
      command: opts.command,
      requestedBy: opts.requestedBy ?? null,
      priority: 1,
    });
    await db.update(checkJobs).set({ queuedAt: new Date(Date.now() - opts.minutesAgo * 60_000) }).where(eq(checkJobs.id, job.id));
    return job;
  };

  const order = async (capacity?: number) => (await q.list(co!.id, new Date(), capacity)).rows.filter((r) => r.state === "waiting").map((r) => r.ticketId);
  return { db, q, co: co!, p: p!, ceo: ceo!, dev: dev!, bg: bg!, runner: runner!, addTicket, enqueue, order };
}

describe("fixesLive pre-review check queue priority (BOS-4234)", () => {
  it("starts a trusted fixesLive quick pre-review check ahead of two queued merge checks without prioritise_merge", async () => {
    const s = await setup();
    const m1 = await s.addTicket();
    const m2 = await s.addTicket({ urgent: true });
    const liveFix = await s.addTicket({ fixesLive: "server freezes under load", assigneeAgentId: s.bg.id });
    const plainUrgent = await s.addTicket({ urgent: true });

    await s.enqueue(m1.id, { kind: "merge", minutesAgo: 25 });
    await s.enqueue(m2.id, { kind: "merge", minutesAgo: 20 });
    const liveJob = await s.enqueue(liveFix.id, { kind: "pre_review", minutesAgo: 1 });
    await s.enqueue(plainUrgent.id, { kind: "pre_review", minutesAgo: 15 });

    // Trusted fixesLive quick pre-review check goes first; plain urgent pre-review check goes ahead of the two young merges
    // (BOS-4518), with urgent m2 before ordinary m1.
    expect(await s.order()).toEqual([liveFix.id, plainUrgent.id, m2.id, m1.id]);

    const rows = (await s.q.list(s.co.id)).rows;
    const liveRow = rows.find((r) => r.ticketId === liveFix.id)!;
    expect(liveRow.why).toBe("fixes a live problem");
    expect(liveRow.lane).toBeNull();

    // Claiming on a 1-slot runner takes the fixesLive pre-review check first.
    const [claimed] = await s.q.claimNext(s.runner.id, new Date(), s.co.id, 1);
    expect(claimed!.id).toBe(liveJob.id);
  });

  it("does NOT lift an untrusted (assignee-set) fixesLive check or a full-scope pre-review check", async () => {
    const s = await setup();
    const [coB] = await s.db.insert(companies).values({ name: `CoB ${Math.random()}`, ticketPrefix: "OTR" }).returning();
    const [pB] = await s.db.insert(projects).values({ companyId: coB!.id, name: "Other" }).returning();

    const mOwn = await s.addTicket();
    const mOther = await s.addTicket({ companyId: coB!.id, projectId: pB!.id });
    const untrustedLive = await s.addTicket({ fixesLive: "assignee self-set claim", trusted: false });
    const fullLive = await s.addTicket({ fixesLive: "real outage", trusted: true });

    await s.enqueue(mOwn.id, { kind: "merge", minutesAgo: 10 });
    await s.enqueue(mOther.id, { kind: "merge", minutesAgo: 5, companyId: coB!.id, projectId: pB!.id });
    await s.enqueue(untrustedLive.id, { kind: "pre_review", scope: "quick", minutesAgo: 1 });
    await s.enqueue(fullLive.id, { kind: "pre_review", scope: "full", minutesAgo: 2 });

    // Within own company, neither untrusted fixesLive nor full-scope fixesLive overtakes the merge.
    expect(await s.order()).toEqual([mOwn.id, fullLive.id, untrustedLive.id]);
    const rows = (await s.q.list(s.co.id)).rows;
    expect(rows.find((r) => r.ticketId === untrustedLive.id)!.why).toBeNull();
    expect(rows.find((r) => r.ticketId === fullLive.id)!.why).toBeNull();

    // On a shared check worker (1 slot, serving all companies), the other company's merge also beats the untrusted check.
    const [worker] = await s.db.insert(checkWorkers).values({ name: "SharedWorker", tokenHash: `wh-${Math.random()}` }).returning();
    const claimed = await s.q.claimOn({ workerId: worker!.id }, 1, new Date());
    expect(claimed.map((j) => j.ticketId)).toEqual([mOwn.id]);
    await s.db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.id, claimed[0]!.id));
    const claimed2 = await s.q.claimOn({ workerId: worker!.id }, 1, new Date());
    expect(claimed2.map((j) => j.ticketId)).toEqual([mOther.id]);
  });

  it("reads fixesLive live: setting via work.updateTicket lifts a waiting quick check and clearing puts it back", async () => {
    const s = await setup();
    const work = workService(s.db);
    const m = await s.addTicket();
    const t = await s.addTicket();
    await s.enqueue(m.id, { kind: "merge", minutesAgo: 20 });
    await s.enqueue(t.id, { kind: "pre_review", minutesAgo: 5 });

    expect(await s.order()).toEqual([m.id, t.id]);

    // Blank/whitespace fixesLive does not lift it.
    await s.db.update(tickets).set({ fixesLive: "   " }).where(eq(tickets.id, t.id));
    expect(await s.order()).toEqual([m.id, t.id]);

    // Setting a real symptom through work.updateTicket marks it trusted and lifts it ahead of the merge at once.
    await work.updateTicket(t.id, { fixesLive: "login page 500s" });
    expect(await s.order()).toEqual([t.id, m.id]);

    // Clearing puts it back behind the merge and removes the trusted mark.
    await work.updateTicket(t.id, { fixesLive: null });
    expect(await s.order()).toEqual([m.id, t.id]);
    expect((await trustedLiveFixTicketIds(s.db, [t.id])).has(t.id)).toBe(false);
  });

  it("ranks trusted fixesLive quick checks FIFO among themselves, ahead of starved quick checks and seated merge-queue members, and below fixesMain, landing turn, gate reruns and explicit Move to front", async () => {
    const s = await setup();
    await s.q.setTrain(true);
    await s.q.setSlots(3);
    const fixMain = await s.addTicket();
    const turnHolder = await s.addTicket();
    const gateRerun = await s.addTicket();
    const explicitFront = await s.addTicket();
    const liveOlder = await s.addTicket({ fixesLive: "outage A" });
    const liveNewer = await s.addTicket({ fixesLive: "outage B" });
    const starvedQuick = await s.addTicket();
    const seatedMerge = await s.addTicket();
    const ordinaryMerge = await s.addTicket();

    await s.enqueue(fixMain.id, { kind: "merge", minutesAgo: 1, fixesMain: true });
    await s.enqueue(turnHolder.id, { kind: "merge", minutesAgo: 2 });
    await s.enqueue(gateRerun.id, { kind: "merge", minutesAgo: 3, command: `${GATE_RERUN_MARK} pnpm test` });
    await s.enqueue(explicitFront.id, { kind: "merge", minutesAgo: 4 });
    await s.enqueue(liveOlder.id, { kind: "pre_review", minutesAgo: 10 });
    await s.enqueue(liveNewer.id, { kind: "pre_review", minutesAgo: 2 });
    await s.enqueue(starvedQuick.id, { kind: "pre_review", minutesAgo: Math.ceil(QUICK_STARVE_MS / 60_000) + 10 });
    await s.enqueue(seatedMerge.id, { kind: "merge", minutesAgo: 8 });
    await s.enqueue(ordinaryMerge.id, { kind: "merge", minutesAgo: 15 });

    const tr = trainFor(s.p.id, 3, undefined, 20).train;
    tr.join(seatedMerge.id, { priority: 1, place: 1 });
    expect(tr.seated(seatedMerge.id)).toBe(true);

    await s.q.moveToFront(s.co.id, explicitFront.id, "CEO", "needed first");
    // REBUILDS_FOR_TURN = 2: two rebuilds earn the landing turn.
    landingTurns.rebuilt(s.p.id, turnHolder.id, 25 * 60_000);
    landingTurns.rebuilt(s.p.id, turnHolder.id, 25 * 60_000);
    try {
      expect(await s.order(3)).toEqual([
        fixMain.id,
        turnHolder.id,
        gateRerun.id,
        explicitFront.id,
        liveOlder.id,
        liveNewer.id,
        starvedQuick.id,
        seatedMerge.id,
        ordinaryMerge.id,
      ]);
    } finally {
      landingTurns.done(s.p.id, turnHolder.id);
    }
  });

  it("enforces ordering, seated merge-queue members, and the quick-check reserved slot at 1, 3 and 5 slots", async () => {
    for (const slots of [1, 3, 5] as const) {
      resetTrains();
      const s = await setup();
      await s.q.setTrain(true);
      await s.q.setSlots(slots);

      const seated = await s.addTicket();
      const m1 = await s.addTicket();
      const m2 = await s.addTicket();
      const m3 = await s.addTicket();
      const m4 = await s.addTicket();
      const liveFix = await s.addTicket({ fixesLive: "checkout broken" });
      const plainQuick = await s.addTicket();

      await s.enqueue(seated.id, { kind: "merge", minutesAgo: 10 });
      await s.enqueue(m1.id, { kind: "merge", minutesAgo: 20 });
      await s.enqueue(m2.id, { kind: "merge", minutesAgo: 18 });
      await s.enqueue(m3.id, { kind: "merge", minutesAgo: 16 });
      await s.enqueue(m4.id, { kind: "merge", minutesAgo: 14 });
      await s.enqueue(liveFix.id, { kind: "pre_review", minutesAgo: 1 });
      await s.enqueue(plainQuick.id, { kind: "pre_review", minutesAgo: 2 });

      const tr = trainFor(s.p.id, 3, undefined, 20).train;
      tr.join(seated.id, { priority: 1, place: 1 });
      expect(tr.seated(seated.id)).toBe(true);

      const claimed = await s.q.claimNext(s.runner.id, new Date(), s.co.id, slots);
      expect(claimed).toHaveLength(slots);
      // liveFix always claims slot 1 (ahead of seated merge and ordinary merges).
      expect(claimed[0]!.ticketId).toBe(liveFix.id);
      if (slots === 1) {
        expect(claimed.map((j) => j.ticketId)).toEqual([liveFix.id]);
      } else if (slots === 3) {
        // Slot 1: liveFix (quick); slot 2: seated merge (trainFirst); slot 3: m1 (merge; 2 long jobs < 3 - 1? No, 2 long jobs = 3 - 1, wait: liveFix is quick so running merges = 1, m1 makes 2, which leaves 0 slots; quick reserve holds when mergeInEither + longCheck >= either - 1).
        // With liveFix already claimed (1 quick), 2 slots left: seated (merge #1, 0 < 2 -> admitted), then m1 (merge #2, 1 < 2 -> admitted! Wait: quickWaits is still true because plainQuick waits, and mergeInEither(1) >= either(3)-1(2) is FALSE, so m1 is admitted; on 3 slots, 1 quick + 2 merges = 3 slots used!).
        expect(claimed[1]!.ticketId).toBe(seated.id);
        expect(claimed[2]!.ticketId).toBe(m1.id);
      } else if (slots === 5) {
        // 1 quick (liveFix) + 4 merges? Check admits: after liveFix (quick), seated (m=1), m1 (m=2), m2 (m=3), m3 (m=4 -> mergeInEither=3 < 4 -> admitted! Total 5: liveFix + seated + m1 + m2 + m3).
        expect(claimed.map((j) => j.ticketId)).toEqual([liveFix.id, seated.id, m1.id, m2.id, m3.id]);
      }

      // Also verify the DR-056 quick-check reserved slot when merges fill slots - 1 and a liveFix quick check waits behind a merge that has waited MERGE_STARVE_MS.
      if (slots >= 3) {
        const s2 = await setup();
        await s2.q.setSlots(slots);
        const merges: string[] = [];
        for (let i = 0; i < slots; i++) {
          const mt = await s2.addTicket();
          merges.push(mt.id);
          await s2.enqueue(mt.id, { kind: "merge", minutesAgo: Math.ceil(MERGE_STARVE_MS / 60_000) + 5 + (slots - i) });
        }
        const lf = await s2.addTicket({ fixesLive: "live error" });
        await s2.enqueue(lf.id, { kind: "pre_review", minutesAgo: 1 });

        // Because merges are past MERGE_STARVE_MS, merges sort first, AND admits keeps the last slot for the waiting quick check (lf)!
        const claimed2 = await s2.q.claimNext(s2.runner.id, new Date(), s2.co.id, slots);
        expect(claimed2).toHaveLength(slots);
        expect(claimed2.slice(0, slots - 1).map((j) => j.ticketId)).toEqual(merges.slice(0, slots - 1));
        expect(claimed2[slots - 1]!.ticketId).toBe(lf.id);
      }
    }
  });

  it("yields to merges past MERGE_STARVE_MS (3+ slots, 1-slot turn alternation, and cross-company shared worker)", async () => {
    // 1) Multi-slot: starved merge beats trusted fixesLive quick check.
    const s = await setup();
    await s.q.setSlots(3);
    const starvedMerge = await s.addTicket();
    const liveFix = await s.addTicket({ fixesLive: "live outage" });
    await s.enqueue(starvedMerge.id, { kind: "merge", minutesAgo: Math.ceil(MERGE_STARVE_MS / 60_000) + 5 });
    await s.enqueue(liveFix.id, { kind: "pre_review", minutesAgo: 1 });
    expect(await s.order(3)).toEqual([starvedMerge.id, liveFix.id]);
    // When yielded to a late merge, list() does not label the live-fix check as lifted ahead of merges.
    const listedYielded = await s.q.list(s.co.id, new Date(), 3);
    expect(listedYielded.rows.find((r) => r.ticketId === liveFix.id)?.why).toBeNull();

    // 2) 1-slot turn alternation (BOS-4083): after a pre_review starts, next turn goes to the starved merge; after that merge starts, next turn goes back to fixesLive.
    const s1 = await setup();
    await s1.q.setSlots(1);
    const m1 = await s1.addTicket();
    const lf1 = await s1.addTicket({ fixesLive: "outage 1" });
    const lf2 = await s1.addTicket({ fixesLive: "outage 2" });
    await s1.enqueue(m1.id, { kind: "merge", minutesAgo: Math.ceil(MERGE_STARVE_MS / 60_000) + 5 });
    const jLf1 = await s1.enqueue(lf1.id, { kind: "pre_review", minutesAgo: 3 });
    await s1.enqueue(lf2.id, { kind: "pre_review", minutesAgo: 2 });

    // First claim: no prior check started -> lf1 goes first.
    const [c1] = await s1.q.claimNext(s1.runner.id, new Date(), s1.co.id, 1);
    expect(c1!.id).toBe(jLf1.id);
    await s1.db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.id, c1!.id));

    // Second claim: last started was pre_review -> starved merge m1 takes its turn ahead of lf2!
    const [c2] = await s1.q.claimNext(s1.runner.id, new Date(), s1.co.id, 1);
    expect(c2!.ticketId).toBe(m1.id);
    await s1.db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.id, c2!.id));

    // Third claim: lf2 runs next.
    const [c3] = await s1.q.claimNext(s1.runner.id, new Date(), s1.co.id, 1);
    expect(c3!.ticketId).toBe(lf2.id);

    // 3) Cross-company isolation vs shared worker: Company B has a merge past MERGE_STARVE_MS.
    //    - On Company A's own dedicated runner (and in list(coA)), Company B's late merge MUST NOT suppress Company A's trusted fixesLive lift.
    //    - On a shared check worker, Company A's trusted fixesLive yields to Company B's late merge.
    const sCross = await setup();
    const [coB] = await sCross.db.insert(companies).values({ name: `CoB ${Math.random()}`, ticketPrefix: "OTR" }).returning();
    const [pB] = await sCross.db.insert(projects).values({ companyId: coB!.id, name: "Other" }).returning();
    const mB = await sCross.addTicket({ companyId: coB!.id, projectId: pB!.id });
    const mA = await sCross.addTicket();
    const lfA = await sCross.addTicket({ fixesLive: "Company A outage" });
    await sCross.enqueue(mB.id, { kind: "merge", minutesAgo: Math.ceil(MERGE_STARVE_MS / 60_000) + 5, companyId: coB!.id, projectId: pB!.id });
    await sCross.enqueue(mA.id, { kind: "merge", minutesAgo: 5 });
    await sCross.enqueue(lfA.id, { kind: "pre_review", minutesAgo: 1 });

    // Dedicated runner view & claim for Company A: lfA stays lifted ahead of Company A's own non-late merge mA!
    const listA = await sCross.q.list(sCross.co.id, new Date(), 3);
    expect(listA.rows.map((r) => r.ticketId)).toEqual([lfA.id, mA.id]);
    expect(listA.rows[0]!.why).toBe("fixes a live problem");
    const claimedDedicated = await sCross.q.claimNext(sCross.runner.id, new Date(), sCross.co.id, 1);
    expect(claimedDedicated.map((j) => j.ticketId)).toEqual([lfA.id]);

    // Put lfA back to queued and verify shared check worker yields to Company B's starved merge mB.
    await sCross.db.update(checkJobs).set({ state: "queued", runnerId: null, startedAt: null }).where(eq(checkJobs.id, claimedDedicated[0]!.id));
    const [workerCross] = await sCross.db.insert(checkWorkers).values({ name: "SharedWorker2", tokenHash: `wh-${Math.random()}` }).returning();
    const claimed = await sCross.q.claimOn({ workerId: workerCross!.id }, 1, new Date());
    expect(claimed.map((j) => j.ticketId)).toEqual([mB.id]);
  });
});

describe("CEO check-end wake on prioritise_merge and fixesLive (BOS-4234)", () => {
  function makeDispatcher(s: Awaited<ReturnType<typeof setup>>, wakes: Array<{ agentId: string; ticketId: string; reason: string; note: string }>) {
    return checkDispatcher(s.db, {
      send: () => true,
      isConnected: () => true,
      can: () => true,
      wake: async (agentId, input) => {
        wakes.push({ agentId, ticketId: input.ticketId, reason: input.reason, note: input.note });
        return { id: `wake-${wakes.length}`, outcome: "queued" };
      },
    });
  }

  it("books via the real prioritise_merge MCP handler, survives a server restart, wakes the CEO once on pass, and not on a later check", async () => {
    const s = await setup();
    const t = await s.addTicket();
    const job1 = await s.enqueue(t.id, { kind: "merge", minutesAgo: 1, requestedBy: s.dev.id });

    // Call the real `review` MCP tool with action `prioritise_merge` as the CEO.
    const reviewTool = reviewToolHandler(s.db, { companyId: s.co.id, agentId: s.ceo.id });
    const res = (await reviewTool({ action: "prioritise_merge", ticketId: t.id, reason: "customer blocked" })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeFalsy();
    expect(res.content[0]!.text).toContain("woken when its next check ends");
    expect(await hasCeoCheckWatch(s.db, t.id)).toBe(true);

    // Simulate a server restart between booking and check completion: brand new checkQueue + checkDispatcher over the same DB.
    const wakes: Array<{ agentId: string; ticketId: string; reason: string; note: string }> = [];
    const restartedQueue = checkQueue(s.db);
    const restartedDisp = makeDispatcher(s, wakes);

    await restartedQueue.claimNext(s.runner.id, new Date(), s.co.id, 1);
    await restartedDisp.onDone(s.runner.id, { jobId: job1.id, commit: job1.commit, exitCode: 0, timedOut: false, tail: "ok" });

    expect(await hasCeoCheckWatch(s.db, t.id)).toBe(false);
    expect(wakes).toHaveLength(2);
    const ceoWake = wakes.find((w) => w.agentId === s.ceo.id)!;
    expect(ceoWake.reason).toBe(LIVE_CHECK_RESULT_WAKE);
    expect(ceoWake.ticketId).toBe(t.id);
    expect(ceoWake.note).toContain("passed");
    expect(ceoWake.note).toContain("you moved it to the front");
    expect(wakes.find((w) => w.agentId === s.dev.id)?.reason).toBe("check_result");

    // Second check on the same ticket does not wake the CEO again.
    wakes.length = 0;
    const job2 = await s.enqueue(t.id, { kind: "merge", minutesAgo: 0, requestedBy: s.dev.id });
    await restartedQueue.claimNext(s.runner.id, new Date(), s.co.id, 1);
    await restartedDisp.onDone(s.runner.id, { jobId: job2.id, commit: job2.commit, exitCode: 0, timedOut: false, tail: "ok" });
    expect(wakes.filter((w) => w.agentId === s.ceo.id)).toHaveLength(0);
  });

  it("wakes the CEO on failure after a restart, keeps booking across cancelled checks, and includes check_log pointer on stuck checks", async () => {
    const s = await setup();
    const t = await s.addTicket();

    const work = workService(s.db);
    await work.updateTicket(t.id, { fixesLive: "runner OOMs under load" });
    expect(await hasCeoCheckWatch(s.db, t.id)).toBe(true);

    // First dispatcher cancels a superseded check.
    const wakes1: Array<{ agentId: string; ticketId: string; reason: string; note: string }> = [];
    const disp1 = makeDispatcher(s, wakes1);
    const j1 = await s.enqueue(t.id, { kind: "pre_review", minutesAgo: 2, requestedBy: s.dev.id });
    await disp1.cancel(j1.id, "superseded by newer commit");
    expect(await hasCeoCheckWatch(s.db, t.id)).toBe(true);
    expect(wakes1.filter((w) => w.agentId === s.ceo.id)).toHaveLength(0);

    // Server restarts: fresh dispatcher instance completes the real next check as failed.
    const wakes2: Array<{ agentId: string; ticketId: string; reason: string; note: string }> = [];
    const disp2 = makeDispatcher(s, wakes2);
    const j2 = await s.enqueue(t.id, { kind: "pre_review", minutesAgo: 1, requestedBy: s.dev.id });
    await checkQueue(s.db).claimNext(s.runner.id, new Date(), s.co.id, 1);
    await disp2.onDone(s.runner.id, { jobId: j2.id, commit: j2.commit, exitCode: 1, timedOut: false, tail: "FAIL test/foo.test.ts" });

    expect(await hasCeoCheckWatch(s.db, t.id)).toBe(false);
    const ceoWake = wakes2.find((w) => w.agentId === s.ceo.id)!;
    expect(ceoWake.reason).toBe(LIVE_CHECK_RESULT_WAKE);
    expect(ceoWake.note).toContain("FAILED");
    expect(ceoWake.note).toContain("fixing a live problem");
    expect(ceoWake.note).toContain("FAIL test/foo.test.ts");

    // Stuck check with a kept log includes the check_log pointer in the CEO wake.
    await bookCeoCheckWatch(s.db, { companyId: s.co.id, ticketId: t.id, trigger: "fixesLive" });
    const j3 = await s.enqueue(t.id, { kind: "pre_review", minutesAgo: 1 });
    const oldAt = new Date(Date.now() - 40 * 60_000);
    await s.q.claimNext(s.runner.id, oldAt, s.co.id, 1);
    await s.db.update(checkJobs).set({ logTail: "hanging test output", lastOutputAt: oldAt }).where(eq(checkJobs.id, j3.id));
    wakes2.length = 0;
    await disp2.sweep(new Date());
    const stuckWake = wakes2.find((w) => w.agentId === s.ceo.id)!;
    expect(stuckWake.reason).toBe(LIVE_CHECK_RESULT_WAKE);
    expect(stuckWake.note).toContain("did not finish");
    expect(stuckWake.note).toContain("check_log");
    const [keptLog] = await s.db.select().from(checkJobLogs).where(eq(checkJobLogs.jobId, j3.id));
    expect(keptLog).toBeTruthy();
  });

  it("clears watches on close/merge, skips noCode tickets, prunes orphans in sweep, and does not double-wake CEO", async () => {
    const s = await setup();
    const work = workService(s.db);
    const board = await work.createProject(s.co.id, "Board");

    // noCode ticket with fixesLive does not book a check watch.
    const noCodeTicket = await work.createTicket(board.id, { title: "Docs live fix", fixesLive: "broken install command", noCode: true });
    expect(await hasCeoCheckWatch(s.db, noCodeTicket.id)).toBe(false);

    // Code ticket books a watch; moving to done clears both watch and trusted mark.
    const toClose = await work.createTicket(board.id, { title: "Live outage fix", fixesLive: "webhooks dropped" });
    expect(await hasCeoCheckWatch(s.db, toClose.id)).toBe(true);
    expect((await trustedLiveFixTicketIds(s.db, [toClose.id])).has(toClose.id)).toBe(true);
    await moveTicket(s.db, toClose.id, "done", { outcome: "cancelled" });
    expect(await hasCeoCheckWatch(s.db, toClose.id)).toBe(false);
    expect((await trustedLiveFixTicketIds(s.db, [toClose.id])).has(toClose.id)).toBe(false);

    // Merging via recordTicketMerge (including reused: "passed" merges) clears both watch and trusted mark.
    const toMerge = await work.createTicket(board.id, { title: "Live merge fix", fixesLive: "500 on checkout" });
    expect(await hasCeoCheckWatch(s.db, toMerge.id)).toBe(true);
    await recordTicketMerge(s.db, { companyId: s.co.id, ticketId: toMerge.id, commit: "abc1234", at: new Date() });
    expect(await hasCeoCheckWatch(s.db, toMerge.id)).toBe(false);
    expect((await trustedLiveFixTicketIds(s.db, [toMerge.id])).has(toMerge.id)).toBe(false);

    // sweep() prunes orphaned settings rows (e.g. deleted ticket or already merged ticket),
    // ignores unrelated keys matched by SQL LIKE `_` wildcard, and handles non-UUID suffixes without throwing.
    const orphanId = randomUUID();
    await bookCeoCheckWatch(s.db, { companyId: s.co.id, ticketId: orphanId, trigger: "prioritise_merge" });
    await setLiveFixTrusted(s.db, orphanId, "ceo");
    const wildcardKey = "ceoXcheckXwatch:unrelated";
    const nonUuidKey = "ceo_check_watch:not-a-uuid";
    await s.db.insert(settings).values([
      { key: wildcardKey, value: { keep: true } },
      { key: nonUuidKey, value: { stale: true } },
    ]);
    const wakes: Array<{ agentId: string; ticketId: string; reason: string; note: string }> = [];
    const disp = makeDispatcher(s, wakes);
    await disp.sweep(new Date());
    expect(await hasCeoCheckWatch(s.db, orphanId)).toBe(false);
    expect((await trustedLiveFixTicketIds(s.db, [orphanId])).has(orphanId)).toBe(false);
    const [keptWildcard] = await s.db.select().from(settings).where(eq(settings.key, wildcardKey));
    expect(keptWildcard).toBeTruthy();
    const [prunedNonUuid] = await s.db.select().from(settings).where(eq(settings.key, nonUuidKey));
    expect(prunedNonUuid).toBeUndefined();

    // Clearing fixesLive clears a fixesLive booking, does NOT clear a prioritise_merge booking, and CEO self-request doesn't double-wake.
    const created = await work.createTicket(board.id, { title: "Live outage 2", fixesLive: "webhooks dropped" });
    await work.updateTicket(created.id, { fixesLive: null });
    expect(await hasCeoCheckWatch(s.db, created.id)).toBe(false);

    await bookCeoCheckWatch(s.db, { companyId: s.co.id, ticketId: created.id, trigger: "prioritise_merge" });
    await work.updateTicket(created.id, { fixesLive: null });
    expect(await hasCeoCheckWatch(s.db, created.id)).toBe(true);

    await work.updateTicket(created.id, { fixesLive: "webhooks dropped" });
    const j = await s.enqueue(created.id, { kind: "pre_review", minutesAgo: 1, requestedBy: s.ceo.id });
    await s.q.claimNext(s.runner.id, new Date(), s.co.id, 1);
    await disp.onDone(s.runner.id, { jobId: j.id, commit: j.commit, exitCode: 0, timedOut: false, tail: "all green" });

    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.agentId).toBe(s.ceo.id);
    expect(wakes[0]!.reason).toBe(LIVE_CHECK_RESULT_WAKE);
  });
});
