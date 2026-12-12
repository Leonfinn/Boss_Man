// BOS-4234: live-fault (fixesLive) tickets' pre-review checks join the moved-to-front group by themselves,
// and prioritise_merge or setting fixesLive books the CEO a one-shot wake for the end of that ticket's next check.
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { checkQueue, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { checkDispatcher } from "../src/services/check-dispatcher.js";
import { bookCeoCheckWatch, hasCeoCheckWatch, LIVE_CHECK_RESULT_WAKE } from "../src/services/ceo-check-watch.js";
import { workService } from "../src/services/work.js";
import { GATE_RERUN_MARK } from "../src/services/ci-flake.js";
import { landingTurns } from "../src/services/landing-turn.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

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

  const addTicket = async (opts: { urgent?: boolean; fixesLive?: string | null; assigneeAgentId?: string | null } = {}) => {
    n++;
    const [t] = await db
      .insert(tickets)
      .values({
        companyId: co!.id,
        projectId: p!.id,
        title: `Ticket ${n}`,
        number: n,
        urgent: opts.urgent ?? false,
        fixesLive: opts.fixesLive ?? null,
        assigneeAgentId: opts.assigneeAgentId ?? dev!.id,
      })
      .returning();
    return t!;
  };

  const enqueue = async (
    ticketId: string,
    opts: { kind: "merge" | "pre_review"; scope?: "quick" | "full"; minutesAgo: number; fixesMain?: boolean; command?: string; requestedBy?: string | null },
  ) => {
    n++;
    const { job } = await q.enqueue({
      companyId: co!.id,
      projectId: p!.id,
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

  const order = async () => (await q.list(co!.id)).rows.filter((r) => r.state === "waiting").map((r) => r.ticketId);
  return { db, q, co: co!, p: p!, ceo: ceo!, dev: dev!, bg: bg!, runner: runner!, addTicket, enqueue, order };
}

describe("fixesLive pre-review check queue priority (BOS-4234)", () => {
  it("starts a fixesLive pre-review check ahead of two queued merge checks without prioritise_merge", async () => {
    const s = await setup();
    const m1 = await s.addTicket();
    const m2 = await s.addTicket({ urgent: true });
    const liveFix = await s.addTicket({ fixesLive: "server freezes under load", assigneeAgentId: s.bg.id });
    const plainUrgent = await s.addTicket({ urgent: true });

    await s.enqueue(m1.id, { kind: "merge", minutesAgo: 30 });
    await s.enqueue(m2.id, { kind: "merge", minutesAgo: 20 });
    const liveJob = await s.enqueue(liveFix.id, { kind: "pre_review", minutesAgo: 1 });
    await s.enqueue(plainUrgent.id, { kind: "pre_review", minutesAgo: 15 });

    // fixesLive pre-review check goes first; plain urgent pre-review check still waits behind both merges.
    expect(await s.order()).toEqual([liveFix.id, m2.id, m1.id, plainUrgent.id]);

    const rows = (await s.q.list(s.co.id)).rows;
    const liveRow = rows.find((r) => r.ticketId === liveFix.id)!;
    expect(liveRow.why).toBe("fixes a live problem");
    expect(liveRow.lane).toBeNull();

    // Claiming on a 1-slot runner takes the fixesLive pre-review check first.
    const [claimed] = await s.q.claimNext(s.runner.id, new Date(), s.co.id, 1);
    expect(claimed!.id).toBe(liveJob.id);
  });

  it("reads fixesLive live: setting it lifts a waiting pre-review check and clearing it puts it back", async () => {
    const s = await setup();
    const m = await s.addTicket();
    const t = await s.addTicket();
    await s.enqueue(m.id, { kind: "merge", minutesAgo: 20 });
    await s.enqueue(t.id, { kind: "pre_review", minutesAgo: 5 });

    expect(await s.order()).toEqual([m.id, t.id]);

    // Blank/whitespace fixesLive does not lift it.
    await s.db.update(tickets).set({ fixesLive: "   " }).where(eq(tickets.id, t.id));
    expect(await s.order()).toEqual([m.id, t.id]);

    // Setting a real symptom lifts it ahead of the merge at once.
    await s.db.update(tickets).set({ fixesLive: "login page 500s" }).where(eq(tickets.id, t.id));
    expect(await s.order()).toEqual([t.id, m.id]);

    // Clearing puts it back behind the merge.
    await s.db.update(tickets).set({ fixesLive: null }).where(eq(tickets.id, t.id));
    expect(await s.order()).toEqual([m.id, t.id]);
  });

  it("ranks fixesLive pre-review checks FIFO among themselves, ahead of starved quick checks, and below fixesMain, landing turn, gate reruns and explicit Move to front", async () => {
    const s = await setup();
    const fixMain = await s.addTicket();
    const turnHolder = await s.addTicket();
    const gateRerun = await s.addTicket();
    const explicitFront = await s.addTicket();
    const liveOlder = await s.addTicket({ fixesLive: "outage A" });
    const liveNewer = await s.addTicket({ fixesLive: "outage B" });
    const starvedQuick = await s.addTicket();
    const ordinaryMerge = await s.addTicket();

    await s.enqueue(fixMain.id, { kind: "merge", minutesAgo: 1, fixesMain: true });
    await s.enqueue(turnHolder.id, { kind: "merge", minutesAgo: 2 });
    await s.enqueue(gateRerun.id, { kind: "merge", minutesAgo: 3, command: `${GATE_RERUN_MARK} pnpm test` });
    await s.enqueue(explicitFront.id, { kind: "merge", minutesAgo: 4 });
    await s.enqueue(liveOlder.id, { kind: "pre_review", minutesAgo: 10 });
    await s.enqueue(liveNewer.id, { kind: "pre_review", minutesAgo: 2 });
    await s.enqueue(starvedQuick.id, { kind: "pre_review", minutesAgo: Math.ceil(QUICK_STARVE_MS / 60_000) + 10 });
    await s.enqueue(ordinaryMerge.id, { kind: "merge", minutesAgo: 15 });

    await s.q.moveToFront(s.co.id, explicitFront.id, "CEO", "needed first");
    landingTurns.rebuilt(s.p.id, turnHolder.id, 25 * 60_000);
    landingTurns.rebuilt(s.p.id, turnHolder.id, 25 * 60_000);
    try {
      expect(await s.order()).toEqual([
        fixMain.id,
        turnHolder.id,
        gateRerun.id,
        explicitFront.id,
        liveOlder.id,
        liveNewer.id,
        starvedQuick.id,
        ordinaryMerge.id,
      ]);
    } finally {
      landingTurns.done(s.p.id, turnHolder.id);
    }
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

  it("wakes the CEO once when the next check passes after prioritise_merge, and not on a later check", async () => {
    const s = await setup();
    const t = await s.addTicket();
    const wakes: Array<{ agentId: string; ticketId: string; reason: string; note: string }> = [];
    const disp = makeDispatcher(s, wakes);

    await bookCeoCheckWatch(s.db, { companyId: s.co.id, ticketId: t.id, trigger: "prioritise_merge" });
    expect(await hasCeoCheckWatch(s.db, t.id)).toBe(true);

    const job1 = await s.enqueue(t.id, { kind: "merge", minutesAgo: 1, requestedBy: s.dev.id });
    await s.q.claimNext(s.runner.id, new Date(), s.co.id, 1);
    await disp.onDone(s.runner.id, { jobId: job1.id, commit: job1.commit, exitCode: 0, timedOut: false, tail: "ok" });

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
    await s.q.claimNext(s.runner.id, new Date(), s.co.id, 1);
    await disp.onDone(s.runner.id, { jobId: job2.id, commit: job2.commit, exitCode: 0, timedOut: false, tail: "ok" });
    expect(wakes.filter((w) => w.agentId === s.ceo.id)).toHaveLength(0);
  });

  it("wakes the CEO on failure with the log tail, and keeps the booking across cancelled/superseded checks", async () => {
    const s = await setup();
    const t = await s.addTicket();
    const wakes: Array<{ agentId: string; ticketId: string; reason: string; note: string }> = [];

    // Book via work.updateTicket setting fixesLive (survives a fresh dispatcher instance).
    const work = workService(s.db);
    await work.updateTicket(t.id, { fixesLive: "runner OOMs under load" });
    expect(await hasCeoCheckWatch(s.db, t.id)).toBe(true);

    const disp = makeDispatcher(s, wakes);

    // First check is cancelled (e.g. superseded) — must NOT consume the booking or wake the CEO.
    const j1 = await s.enqueue(t.id, { kind: "pre_review", minutesAgo: 2, requestedBy: s.dev.id });
    await disp.cancel(j1.id, "superseded by newer commit");
    expect(await hasCeoCheckWatch(s.db, t.id)).toBe(true);
    expect(wakes.filter((w) => w.agentId === s.ceo.id)).toHaveLength(0);

    // Real next check fails — wakes the CEO with failure details.
    const j2 = await s.enqueue(t.id, { kind: "pre_review", minutesAgo: 1, requestedBy: s.dev.id });
    await s.q.claimNext(s.runner.id, new Date(), s.co.id, 1);
    await disp.onDone(s.runner.id, { jobId: j2.id, commit: j2.commit, exitCode: 1, timedOut: false, tail: "FAIL test/foo.test.ts" });

    expect(await hasCeoCheckWatch(s.db, t.id)).toBe(false);
    const ceoWake = wakes.find((w) => w.agentId === s.ceo.id)!;
    expect(ceoWake.reason).toBe(LIVE_CHECK_RESULT_WAKE);
    expect(ceoWake.note).toContain("FAILED");
    expect(ceoWake.note).toContain("fixing a live problem");
    expect(ceoWake.note).toContain("FAIL test/foo.test.ts");
  });

  it("does not double-wake the CEO when the CEO requested the check, and clears fixesLive booking when cleared", async () => {
    const s = await setup();
    const work = workService(s.db);
    const board = await work.createProject(s.co.id, "Board");
    const created = await work.createTicket(board.id, {
      title: "Live outage fix",
      fixesLive: "webhooks dropped",
    });
    expect(await hasCeoCheckWatch(s.db, created.id)).toBe(true);

    // Clearing fixesLive clears a fixesLive booking.
    await work.updateTicket(created.id, { fixesLive: null });
    expect(await hasCeoCheckWatch(s.db, created.id)).toBe(false);

    // Clearing fixesLive does NOT clear a prioritise_merge booking.
    await bookCeoCheckWatch(s.db, { companyId: s.co.id, ticketId: created.id, trigger: "prioritise_merge" });
    await work.updateTicket(created.id, { fixesLive: null });
    expect(await hasCeoCheckWatch(s.db, created.id)).toBe(true);

    // Re-setting fixesLive books again; if CEO requested the check, CEO gets only the immediate live check result wake.
    await work.updateTicket(created.id, { fixesLive: "webhooks dropped" });
    const wakes: Array<{ agentId: string; ticketId: string; reason: string; note: string }> = [];
    const disp = makeDispatcher(s, wakes);
    const j = await s.enqueue(created.id, { kind: "pre_review", minutesAgo: 1, requestedBy: s.ceo.id });
    await s.q.claimNext(s.runner.id, new Date(), s.co.id, 1);
    await disp.onDone(s.runner.id, { jobId: j.id, commit: j.commit, exitCode: 0, timedOut: false, tail: "all green" });

    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.agentId).toBe(s.ceo.id);
    expect(wakes[0]!.reason).toBe(LIVE_CHECK_RESULT_WAKE);
  });
});
