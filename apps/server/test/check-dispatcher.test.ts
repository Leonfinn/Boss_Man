import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, checkWorkers, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue } from "../src/services/check-queue.js";
import { checkDispatcher, MACHINE_FAULT_MARKER, MACHINE_FAULT_RETRIES } from "../src/services/check-dispatcher.js";
import { checkHoldService } from "../src/services/check-hold.js";
import { SLOT_RETRY_ATTEMPTS } from "../src/services/check-slot-wait.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

async function setup(
  mode: "server" | "legacy" = "server",
  scanList?: () => Promise<string | null>,
  warning?: { log?: (m: string) => void; notify?: (n: { level: string; title: string; body: string; link: string }) => Promise<unknown>; isSet?: () => Promise<boolean> },
) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  // BOS-1503: the row is no longer read; "legacy" seeds an old install's row to prove it changes nothing.
  await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: mode });
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [r] = await db.insert(runners).values({ companyId: co!.id, tokenHash: `h${Math.random()}` } as never).returning();
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude", instructions: "x" } as never).returning();
  let n = 0;
  const ticket = async () => {
    n++;
    const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T${n}`, number: n }).returning();
    return t!.id;
  };
  const sent: Array<{ runnerId: string; command: any }> = [];
  const woken: Array<{ agentId: string; note: string }> = [];
  let connected = true;
  let drain = false;
  const d = checkDispatcher(db, {
    drainPending: async () => drain,
    send: (runnerId, command) => (connected ? (sent.push({ runnerId, command }), true) : false),
    isConnected: () => connected,
    can: () => true,
    scanList,
    scanListWarning: warning,
    wake: async (agentId, w) => void woken.push({ agentId, note: w.note }),
  });
  const q = checkQueue(db);
  const req = async (tree: string, extra: Record<string, unknown> = {}) =>
    (await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId: await ticket(), kind: "pre_review", scope: "quick", commit: `c-${tree}`, tree, requestedBy: a!.id, ...extra } as never)).job;
  return { db, d, q, req, sent, woken, runner: r!, setConnected: (v: boolean) => (connected = v), setDrain: (v: boolean) => (drain = v) };
}

describe("check dispatcher", () => {
  it("hands no new check to a runner while a drain is pending, and starts it once the drain ends (BOS-1471)", async () => {
    const s = await setup();
    await s.req("dr1");
    s.setDrain(true);
    await s.d.pump();
    expect(s.sent).toHaveLength(0);
    expect((await s.q.list(s.runner.companyId)).rows.some((r) => r.state === "waiting")).toBe(true);
    s.setDrain(false);
    await s.d.pump();
    expect(s.sent).toHaveLength(1);
  });

  it("starts at most min(check_slots, the runner's reported slots) checks (BOS-1471)", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: "check_slots", value: 3 });
    await s.d.onHello(s.runner.id, [], 1); // the runner runs one at a time, the setting says three
    await s.req("sl-a");
    await s.req("sl-b");
    await s.req("sl-c");
    await s.d.pump();
    expect(s.sent).toHaveLength(1);
    expect(s.d.runnerSlots(s.runner.id)).toBe(1);
    // After the runner is recreated and says 3, the other two start.
    await s.d.onHello(s.runner.id, [s.sent[0]!.command.jobId], 3);
    expect(s.sent).toHaveLength(3);
    // A runner that reports nothing (older image) is not capped.
    await s.d.onHello(s.runner.id, s.sent.map((x) => x.command.jobId));
    expect(s.d.runnerSlots(s.runner.id)).toBeUndefined();
  });

  it("says a merge slot is free only by the slots a connected runner can really run (BOS-4671)", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: "check_slots", value: 3 });
    const free = async () => (await s.d.mergeRoom(s.runner.companyId, new Date(), 20 * 60_000)).free;
    await s.d.onHello(s.runner.id, [], 1);
    expect(await free()).toBe(true);
    await s.req("room-a");
    await s.d.pump();
    expect(await free()).toBe(false);
    await s.d.onHello(s.runner.id, [s.sent[0]!.command.jobId], 3);
    expect(await free()).toBe(true);
    s.setConnected(false);
    expect(await free()).toBe(false);
  });

  it("R46: a free runner slot held by the update pause is listed as idle with its reason, keeps its start time, and clears once the job starts", async () => {
    const s = await setup();
    const job = await s.req("idle1");
    await s.db.insert(settings).values({ key: "deploy_wait", value: { phase: "waiting", approvedAt: new Date().toISOString() } });
    await s.d.pump();
    const [first] = s.d.idleSlots(s.runner.companyId);
    expect(first).toMatchObject({ jobId: job.id, code: "update_hold", expected: true, machine: "the company runner" });
    await s.d.pump();
    expect(s.d.idleSlots(s.runner.companyId)[0]!.since.getTime()).toBe(first!.since.getTime());
    await s.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await s.d.pump();
    expect(s.sent).toHaveLength(1);
    expect(s.d.idleSlots(s.runner.companyId)).toEqual([]);
  });

  it("starts jobs on an install whose stored setting still says legacy (BOS-1503)", async () => {
    const s = await setup("legacy");
    await s.req("t1");
    await s.d.pump();
    expect(s.sent).toHaveLength(1);
  });

  it("hands the owner's private-details list to the runner with the job (BOS-979), and still runs without one", async () => {
    const s = await setup("server", async () => "ip\t192.0.2.77");
    await s.req("sl1", { kind: "merge" });
    await s.d.pump();
    expect(s.sent[0]!.command.scanList).toBe("ip\t192.0.2.77");
    const none = await setup("server", async () => null);
    await none.req("sl2", { kind: "merge" });
    await none.d.pump();
    expect(none.sent[0]!.command).not.toHaveProperty("scanList");
    const broken = await setup("server", async () => Promise.reject(new Error("no key")));
    await broken.req("sl3", { kind: "merge" });
    await broken.d.pump();
    expect(broken.sent[0]!.command.type).toBe("check.run");
    expect(broken.sent[0]!.command).not.toHaveProperty("scanList");
  });

  it("tells the runner each job's kind, read at dispatch, so a lifted pre-review job goes out as merge (BOS-2977)", async () => {
    const s = await setup();
    await s.req("kd1");
    const merge = await s.req("kd2", { kind: "merge" });
    // A full pre-review job still queued is lifted to merge by a merge request for its tree (enqueueIn).
    const lifted = await s.req("kd3", { scope: "full" });
    const lift = await s.q.enqueue({ companyId: s.runner.companyId, projectId: lifted.projectId, ticketId: lifted.ticketId, kind: "merge", scope: "full", commit: lifted.commit, tree: "kd3" });
    expect(lift).toMatchObject({ reused: "live", job: { id: lifted.id, kind: "merge" } });
    await s.db.insert(settings).values({ key: "check_slots", value: 3 });
    await s.d.pump();
    const kindOf = (tree: string) => s.sent.find((x) => x.command.commit === `c-${tree}`)?.command.kind;
    expect(kindOf("kd1")).toBe("pre_review");
    expect(kindOf("kd2")).toBe("merge");
    expect(merge.kind).toBe("merge");
    expect(kindOf("kd3")).toBe("merge");
    // BOS-3145: a pre-review job also carries the mark in its command, for a worker too old to set it from kind; a merge job
    // (and the lifted one) never does, so the gate's run stays strict.
    const commandOf = (tree: string) => s.sent.find((x) => x.command.commit === `c-${tree}`)?.command.command;
    expect(commandOf("kd1")).toMatch(/^export BOSSMAN_PRE_REVIEW_CHECK=1; \S/);
    expect(commandOf("kd2")).not.toContain("BOSSMAN_PRE_REVIEW_CHECK");
    expect(commandOf("kd3")).not.toContain("BOSSMAN_PRE_REVIEW_CHECK");
  });

  it("says so once when a set private-details list can't be read (BOS-1093)", async () => {
    const logs: string[] = [];
    const told: Array<{ title: string; body: string }> = [];
    const s = await setup(
      "server",
      async () => {
        throw new Error("the master key does not match");
      },
      { log: (m) => void logs.push(m), notify: async (n) => void told.push(n), isSet: async () => true },
    );
    await s.req("w1", { kind: "merge" });
    await s.d.pump();
    expect(s.sent[0]!.command).not.toHaveProperty("scanList");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("could not be read");
    expect(logs[0]).toContain("the master key does not match");
    expect(told).toHaveLength(1);
    // A second merge in the same streak doesn't warn or tell again.
    await s.req("w2", { kind: "merge" });
    await s.d.pump();
    expect(logs).toHaveLength(1);
    expect(told).toHaveLength(1);
  });

  it("tells again after the list reads fine and then breaks once more (BOS-1093)", async () => {
    let broken = true;
    const told: unknown[] = [];
    const s = await setup(
      "server",
      async () => {
        if (broken) throw new Error("the master key does not match");
        return "ip\t192.0.2.77";
      },
      { notify: async (n) => void told.push(n), isSet: async () => true },
    );
    await s.req("r1", { kind: "merge" });
    await s.d.pump();
    expect(told).toHaveLength(1);
    broken = false;
    await s.req("r2", { kind: "merge" });
    await s.d.pump();
    expect(told).toHaveLength(1);
    broken = true;
    await s.req("r3", { kind: "merge" });
    await s.d.pump();
    expect(told).toHaveLength(2);
  });

  it("stays silent when no private-details list is set (BOS-1093)", async () => {
    const logs: string[] = [];
    const told: unknown[] = [];
    const s = await setup("server", async () => null, { log: (m) => void logs.push(m), notify: async (n) => void told.push(n), isSet: async () => false });
    await s.req("silent", { kind: "merge" });
    await s.d.pump();
    expect(s.sent[0]!.command).not.toHaveProperty("scanList");
    expect(logs).toHaveLength(0);
    expect(told).toHaveLength(0);
  });

  it("does not hand the list to an agent-requested check (BOS-1043: no guessing oracle)", async () => {
    const s = await setup("server", async () => "ip\t192.0.2.77");
    await s.req("sl4"); // kind pre_review
    await s.d.pump();
    expect(s.sent[0]!.command.type).toBe("check.run");
    expect(s.sent[0]!.command).not.toHaveProperty("scanList");
  });

  it("gives a full job a longer time limit than a quick one", async () => {
    const s = await setup();
    const quick = await s.req("q1");
    await s.d.pump();
    expect(s.sent[0]!.command.timeoutMs).toBe(30 * 60_000);
    await s.d.onDone(s.runner.id, { jobId: quick.id, commit: quick.commit, exitCode: 0, timedOut: false, tail: "" });
    await s.req("f1", { scope: "full", kind: "merge" });
    await s.d.pump();
    expect(s.sent.find((m) => m.command.type === "check.run" && m.command.commit === "c-f1")!.command.timeoutMs).toBe(90 * 60_000);
  });

  it("starts one job per slot, then the next when the first ends, and wakes the requester", async () => {
    const s = await setup();
    const a = await s.req("t1");
    const b = await s.req("t2");
    await s.d.pump();
    expect(s.sent.map((m) => m.command.jobId)).toEqual([a.id]);
    await s.d.onDone(s.runner.id, { jobId: a.id, commit: a.commit, exitCode: 0, timedOut: false, tail: "ok" });
    expect(s.woken).toHaveLength(1);
    expect(s.woken[0]!.note).toContain("passed");
    expect(s.sent.map((m) => m.command.type)).toEqual(["check.run", "check.ack", "check.run"]);
    expect(s.sent[2]!.command.jobId).toBe(b.id);
  });

  it("puts a check back in line when its install stopped on a machine fault, a few times, then lets it fail (BOS-1628)", async () => {
    const s = await setup();
    const a = await s.req("mf1");
    await s.d.pump();
    const fault = (n: number) => `ERR_PNPM_EAGAIN (try ${n})\n${MACHINE_FAULT_MARKER} (exit 75)`;
    for (let i = 1; i <= MACHINE_FAULT_RETRIES; i++) {
      await s.d.onDone(s.runner.id, { jobId: a.id, commit: a.commit, exitCode: 75, timedOut: false, tail: fault(i) });
      // Back in line and started again, and the agent was not woken with a failure.
      expect(s.woken).toHaveLength(0);
      const [row] = await (await shared).db.select().from(checkJobs).where(eq(checkJobs.id, a.id));
      expect(row!.state).toBe("running");
    }
    expect(s.sent.filter((m) => m.command.type === "check.run")).toHaveLength(MACHINE_FAULT_RETRIES + 1);
    // One more: the retries are used up, so it ends as a failed check with its log.
    await s.d.onDone(s.runner.id, { jobId: a.id, commit: a.commit, exitCode: 75, timedOut: false, tail: fault(4) });
    const [row] = await (await shared).db.select().from(checkJobs).where(eq(checkJobs.id, a.id));
    expect(row!.state).toBe("failed");
    expect(s.woken).toHaveLength(1);
  });

  // BOS-4902: a quick check that only timed out waiting for a check slot ran nothing, so it goes back in line at its old
  // place, up to SLOT_RETRY_ATTEMPTS tries; after the last one it ends and says it never ran.
  for (const [name, tail] of [
    ["a plain lock wait", "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock"],
    ["a queue that made no progress", "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock: the queue made no progress for 120 min (place 1 of 1; the check holding the slot has not changed)"],
  ] as const) {
    it(`queues a quick check again after ${name}, a stated number of times (BOS-4902)`, async () => {
      const s = await setup();
      const a = await s.req("slot1");
      await s.d.pump();
      for (let tries = 1; tries < SLOT_RETRY_ATTEMPTS; tries++) {
        await s.d.onDone(s.runner.id, { jobId: a.id, commit: a.commit, exitCode: 75, timedOut: false, tail });
        expect(s.woken).toHaveLength(0);
        const [row] = await (await shared).db.select().from(checkJobs).where(eq(checkJobs.id, a.id));
        expect(row!.state).toBe("running");
        expect(row!.id).toBe(a.id);
      }
      expect(s.sent.filter((m) => m.command.type === "check.run")).toHaveLength(SLOT_RETRY_ATTEMPTS);
      // The last try times out too: the retries are used up, so it ends and the result says nothing was tested.
      await s.d.onDone(s.runner.id, { jobId: a.id, commit: a.commit, exitCode: 75, timedOut: false, tail });
      const [row] = await (await shared).db.select().from(checkJobs).where(eq(checkJobs.id, a.id));
      expect(row!.state).toBe("failed");
      expect(s.woken).toHaveLength(1);
      expect(s.woken[0]!.note).toContain("never ran");
    });
  }

  it("with a CEO present, exhausting slot retries wakes only the CEO, not the author (BOS-4902)", async () => {
    const s = await setup();
    const [ceo] = await s.db.insert(agents).values({ companyId: s.runner.companyId, name: "CEO", role: "ceo", agentKind: "claude", instructions: "x" } as never).returning();
    const a = await s.req("slot-ceo");
    let n = 0;
    const d = checkDispatcher(s.db, {
      send: () => true,
      isConnected: () => true,
      can: () => true,
      wake: async (agentId, w) => (s.woken.push({ agentId, note: w.note }), { id: `wake-${++n}`, outcome: "ok" }),
    });
    await d.pump();
    const tail = "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock";
    for (let tries = 1; tries <= SLOT_RETRY_ATTEMPTS; tries++) {
      await d.onDone(s.runner.id, { jobId: a.id, commit: a.commit, exitCode: 75, timedOut: false, tail });
    }
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, a.id));
    expect(row!.state).toBe("failed");
    expect(s.woken).toHaveLength(1);
    expect(s.woken[0]!.agentId).toBe(ceo!.id);
    expect(s.woken[0]!.note).toContain("never ran");
    expect(s.woken.some((w) => w.agentId !== ceo!.id)).toBe(false);
  });

  // BOS-4902 / BOS-3955: a server restart partway through the retry/hold loses the in-memory retry count (a few more tries)
  // but keeps the requeued job's place, tells the CEO once, and settles both a pass and a timeout cleanly.
  it("a server restart mid-retry keeps the requeued job's place, tells the CEO once, and settles a pass and a timeout cleanly (BOS-4902)", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: "check_slots", value: 2 });
    const [ceo] = await s.db.insert(agents).values({ companyId: s.runner.companyId, name: "CEO", role: "ceo", agentKind: "claude", instructions: "x" } as never).returning();
    const tail = "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock";
    const failing = await s.req("restart-fail", { requestedBy: null });
    const passing = await s.req("restart-pass", { requestedBy: null });
    for (const job of [failing, passing]) {
      await s.db.update(checkJobs).set({ requestedBy: null }).where(eq(checkJobs.id, job.id));
      await s.db.update(tickets).set({ systemState: "review", checkHoldAt: new Date() }).where(eq(tickets.id, job.ticketId));
    }
    const [beforeFail] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, failing.id));
    const woke: Array<{ agentId: string; ticketId: string; note: string }> = [];
    const opened: string[] = [];
    let wakeSeq = 0;
    const wake = async (agentId: string, w: { ticketId: string; reason: string; note: string; priority?: number }) => (woke.push({ agentId, ticketId: w.ticketId, note: w.note }), { id: `wake-${++wakeSeq}`, outcome: "ok" });
    const hold1 = checkHoldService(s.db, { openReviews: async (id) => void opened.push(id), wake });
    const d1 = checkDispatcher(s.db, { send: () => true, isConnected: () => true, can: () => true, wake, onEnded: (job) => hold1.onEnded(job) });
    await d1.pump();
    expect((await s.db.select().from(checkJobs).where(eq(checkJobs.id, failing.id)))[0]!.state).toBe("running");
    expect((await s.db.select().from(checkJobs).where(eq(checkJobs.id, passing.id)))[0]!.state).toBe("running");
    // First slot timeout: the held quick check goes back in line at its old place and nobody is woken yet.
    await d1.onDone(s.runner.id, { jobId: failing.id, commit: failing.commit, exitCode: 75, timedOut: false, tail });
    const [requeued] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, failing.id));
    expect(requeued!.state).toBe("running");
    expect(requeued!.queuedAt.getTime()).toBe(beforeFail!.queuedAt.getTime());
    expect(woke).toEqual([]);

    // Server restart: fresh dispatcher and hold service on the same database.
    const hold2 = checkHoldService(s.db, { openReviews: async (id) => void opened.push(id), wake });
    const d2 = checkDispatcher(s.db, { send: () => true, isConnected: () => true, can: () => true, wake, onEnded: (job) => hold2.onEnded(job) });
    await d2.pump();
    expect(await hold2.sweep()).toEqual({ released: 0, bounced: 0 });
    expect(woke).toEqual([]);
    // The other requeued/hold ticket passes: its reviews open, no wake.
    await d2.onDone(s.runner.id, { jobId: passing.id, commit: passing.commit, exitCode: 0, timedOut: false, tail: "" });
    expect(opened).toEqual([passing.ticketId]);
    expect((await s.db.select().from(tickets).where(eq(tickets.id, passing.ticketId)))[0]).toMatchObject({ systemState: "review", checkHoldAt: null });
    // The restarted dispatcher retries the failing check a few more times (the in-memory count reset), keeping its old place,
    // then ends it: the CEO is told once and the ticket stays held, never sent back to its author.
    let finished = false;
    for (let i = 0; i < SLOT_RETRY_ATTEMPTS + 2 && !finished; i++) {
      await d2.onDone(s.runner.id, { jobId: failing.id, commit: failing.commit, exitCode: 75, timedOut: false, tail });
      const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, failing.id));
      expect(row!.queuedAt.getTime()).toBe(beforeFail!.queuedAt.getTime());
      finished = row!.state === "failed";
    }
    expect(finished).toBe(true);
    expect(woke).toHaveLength(1);
    expect(woke[0]!.agentId).toBe(ceo!.id);
    expect(woke[0]!.ticketId).toBe(failing.ticketId);
    expect(woke[0]!.note).toContain("never ran");
    const [held] = await s.db.select().from(tickets).where(eq(tickets.id, failing.ticketId));
    expect(held).toMatchObject({ systemState: "review" });
    expect(held!.checkHoldAt).not.toBeNull();
    // A second restart's sweep does not tell the CEO or bounce the ticket again.
    const hold3 = checkHoldService(s.db, { openReviews: async (id) => void opened.push(id), wake });
    expect(await hold3.sweep()).toEqual({ released: 0, bounced: 0 });
    expect(woke).toHaveLength(1);
  });

  it("does not requeue a merge check's slot timeout in the dispatcher (the merge gate retries it itself)", async () => {
    const s = await setup();
    const [t] = await s.db.insert(tickets).values({ companyId: s.runner.companyId, projectId: (await s.db.select().from(projects).limit(1))[0]!.id, title: "merge", number: 999 }).returning();
    const m = (await s.q.enqueue({ companyId: s.runner.companyId, projectId: t!.projectId, ticketId: t!.id, kind: "merge", scope: "full", commit: "c-m", tree: "tm" })).job;
    await s.d.pump();
    await s.d.onDone(s.runner.id, { jobId: m.id, commit: m.commit, exitCode: 75, timedOut: false, tail: "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock" });
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, m.id));
    expect(row!.state).toBe("failed");
  });

  it("ignores an answer for another commit, and still acknowledges it", async () => {
    const s = await setup();
    const a = await s.req("t1");
    await s.d.pump();
    await s.d.onDone(s.runner.id, { jobId: a.id, commit: "other", exitCode: 0, timedOut: false, tail: "" });
    const [row] = await (await shared).db.select().from(checkJobs);
    expect(row!.state).toBe("running");
    expect(s.woken).toHaveLength(0);
  });

  it("puts back in line a job the runner no longer lists after a restart, with a reason", async () => {
    const s = await setup();
    const a = await s.req("t1");
    await s.d.pump();
    s.sent.length = 0;
    await s.d.onHello(s.runner.id, []);
    // Re-queued (the queue service test pins the reason), then started again by the pump.
    expect(s.sent.map((m) => m.command.jobId)).toEqual([a.id]);
  });

  it("keeps a job the runner still lists", async () => {
    const s = await setup();
    const a = await s.req("t1");
    await s.d.pump();
    s.sent.length = 0;
    await s.d.onHello(s.runner.id, [a.id]);
    expect(s.sent).toHaveLength(0);
  });

  it("a runner that can't be reached leaves the job queued with a reason", async () => {
    const s = await setup();
    await s.req("t1");
    s.setConnected(false);
    await s.d.pump();
    const [row] = await (await shared).db.select().from(checkJobs);
    expect(row!.state).toBe("queued");
  });

  it("stuck jobs are cancelled on the runner and their agent is told why", async () => {
    const s = await setup();
    await s.req("t1");
    await s.d.pump();
    s.sent.length = 0;
    const stuck = await s.d.sweep(new Date(Date.now() + 25 * 60_000));
    expect(stuck).toHaveLength(1);
    expect(s.sent[0]!.command.type).toBe("check.cancel");
    expect(s.woken[0]!.note).toMatch(/stuck/);
  });

  it("a server cancel records the reason and wakes the requester", async () => {
    const s = await setup();
    const a = await s.req("t1");
    await s.d.pump();
    await s.d.cancel(a.id, "Cancelled by the owner.");
    expect(s.woken[0]!.note).toMatch(/Cancelled by the owner/);
  });

  it("exports BOSSMAN_MERGE_BASE at dispatch only for merge jobs with a valid hex SHA, without mutating stored command (BOS-4943)", async () => {
    const s = await setup();
    const sha40 = "a1b2c3d4e5".repeat(4);
    const sha64 = "0123456789abcdef".repeat(4);
    await s.db.insert(settings).values({ key: "check_slots", value: 6 });

    const m40 = await s.req("mb40", { kind: "merge", command: "scripts/check-quick.sh", mergeBase: sha40 });
    const m64 = await s.req("mb64", { kind: "merge", command: "scripts/check-quick.sh", mergeBase: sha64 });
    const mNull = await s.req("mbnull", { kind: "merge", command: "scripts/check-quick.sh" });
    const mBad = await s.req("mbbad", { kind: "merge", command: "scripts/check-quick.sh", mergeBase: "HEAD^1; echo pwn" });
    const pre = await s.req("mbpre", { kind: "pre_review", scope: "quick", command: "scripts/check-quick.sh", mergeBase: sha40 });
    // Even if a pre_review row somehow had mergeBase set in DB, dispatch never exports BOSSMAN_MERGE_BASE on pre_review.
    await s.db.update(checkJobs).set({ mergeBase: sha40 }).where(eq(checkJobs.id, pre.id));

    await s.d.pump();

    const cmdOf = (jobId: string) => s.sent.find((x) => x.command.jobId === jobId)?.command.command as string | undefined;
    expect(cmdOf(m40.id)).toBe(`export BOSSMAN_MERGE_BASE=${sha40}; scripts/check-quick.sh`);
    expect(cmdOf(m64.id)).toBe(`export BOSSMAN_MERGE_BASE=${sha64}; scripts/check-quick.sh`);
    expect(cmdOf(mNull.id)).toBe("scripts/check-quick.sh");
    expect(cmdOf(mBad.id)).toBe("scripts/check-quick.sh");
    expect(cmdOf(pre.id)).toBe("export BOSSMAN_PRE_REVIEW_CHECK=1; scripts/check-quick.sh");
    expect(cmdOf(pre.id)).not.toContain("BOSSMAN_MERGE_BASE");

    // Stored command stays untouched for queue reuse, isGateRerun, and named().
    const [stored] = await s.db.select({ command: checkJobs.command }).from(checkJobs).where(eq(checkJobs.id, m40.id));
    expect(stored!.command).toBe("scripts/check-quick.sh");
  });

  it("sends a stop when a runner reconnects still listing a check cancelled while it was disconnected (BOS-4839)", async () => {
    const s = await setup();
    const a = await s.req("dc1", { kind: "merge" });
    await s.d.pump();
    expect(s.sent.map((m) => [m.command.type, m.command.jobId])).toEqual([["check.run", a.id]]);
    s.sent.length = 0;

    // Runner disconnects; server cancels the check (cancel message cannot be delivered).
    s.setConnected(false);
    await s.d.cancel(a.id, "Stopped while disconnected.");
    expect(s.sent).toHaveLength(0);
    const [cancelled] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, a.id));
    expect(cancelled!.state).toBe("cancelled");

    // Another check waits in the queue for the freed slot.
    const b = await s.req("dc2", { kind: "merge" });

    // Runner reconnects still listing the cancelled check: server cancels it and starts the next check.
    s.setConnected(true);
    await s.d.onHello(s.runner.id, [a.id], 1, new Date());
    expect(s.sent.map((m) => [m.runnerId, m.command.type, m.command.jobId])).toEqual([
      [s.runner.id, "check.cancel", a.id],
      [s.runner.id, "check.run", b.id],
    ]);
  });

  it("keeps a running check on reconnect, including one dispatched just after hello arrived (BOS-4839)", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: "check_slots", value: 2 });
    const before = await s.req("keep1");
    await s.d.pump();
    // Simulate a job started well before hello arrived.
    const helloAt = new Date();
    await s.db.update(checkJobs).set({ startedAt: new Date(helloAt.getTime() - 5_000) }).where(eq(checkJobs.id, before.id));

    // A concurrent pump dispatches a second check right after hello arrived (startedAt >= helloAt),
    // so the runner's hello message could not list it yet.
    const after = await s.req("keep2");
    await s.d.pump();
    await s.db.update(checkJobs).set({ startedAt: new Date(helloAt.getTime() + 10) }).where(eq(checkJobs.id, after.id));
    s.sent.length = 0;

    await s.d.onHello(s.runner.id, [before.id], 2, helloAt);
    expect(s.sent).toHaveLength(0);
    const rows = await s.db.select().from(checkJobs);
    expect(rows.find((r) => r.id === before.id)).toMatchObject({ state: "running", runnerId: s.runner.id });
    expect(rows.find((r) => r.id === after.id)).toMatchObject({ state: "running", runnerId: s.runner.id });
  });

  it("stops a job listed by a reconnecting runner only on that runner when another machine now runs it (BOS-4839)", async () => {
    const s = await setup();
    const [worker] = await s.db
      .insert(checkWorkers)
      .values({ name: "W1", tokenHash: `w${Math.random()}`, companyIds: [s.runner.companyId], slots: 1, enabled: true })
      .returning();
    const runnerSent: Array<{ runnerId: string; command: any }> = [];
    const workerSent: Array<{ workerId: string; command: any }> = [];
    const d = checkDispatcher(s.db, {
      drainPending: async () => false,
      send: (runnerId, command) => (runnerSent.push({ runnerId, command }), true),
      isConnected: () => true,
      can: () => true,
      workers: {
        eligible: async () => [],
        send: (workerId, command) => (workerSent.push({ workerId, command }), true),
        isConnected: () => true,
      },
    });

    const a = await s.req("handoff1", { kind: "merge" });
    await d.pump();
    runnerSent.length = 0;

    // Job was handed off to the check worker while the runner was away.
    await s.db.update(checkJobs).set({ runnerId: null, workerId: worker!.id, state: "running" }).where(eq(checkJobs.id, a.id));

    await d.onHello(s.runner.id, [a.id], 1, new Date());
    expect(runnerSent.map((m) => [m.runnerId, m.command.type, m.command.jobId])).toEqual([[s.runner.id, "check.cancel", a.id]]);
    expect(workerSent).toHaveLength(0);
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, a.id));
    expect(row).toMatchObject({ state: "running", runnerId: null, workerId: worker!.id });
  });

  for (const slots of [1, 3, 5]) {
    it(`at ${slots} slot(s), after a server restart partway through, stops a cancelled check on reconnect and keeps running ones (BOS-4839 / BOS-3955)`, async () => {
      const s = await setup();
      await s.db.insert(settings).values({ key: "check_slots", value: slots });
      const initial = [];
      for (let i = 0; i < slots; i++) initial.push(await s.req(`rs-${slots}-${i}`, { kind: i === 0 ? "merge" : "pre_review" }));
      await s.d.pump();
      expect(s.sent.filter((m) => m.command.type === "check.run")).toHaveLength(slots);

      // Runner disconnects; first job is cancelled while disconnected, and a new check is queued.
      s.setConnected(false);
      await s.d.cancel(initial[0]!.id, "Cancelled while disconnected.");
      const replacement = await s.req(`rs-${slots}-next`, { kind: "merge" });

      // Server restarts partway through: fresh dispatcher takes over.
      const afterRestart: Array<{ runnerId: string; command: any }> = [];
      const d2 = checkDispatcher(s.db, {
        drainPending: async () => false,
        send: (runnerId, command) => (afterRestart.push({ runnerId, command }), true),
        isConnected: () => true,
        can: () => true,
      });

      const helloAt = new Date(Date.now() + 1_000);
      await d2.onHello(
        s.runner.id,
        initial.map((j) => j.id),
        slots,
        helloAt,
      );

      expect(afterRestart.filter((m) => m.command.type === "check.cancel").map((m) => m.command.jobId)).toEqual([initial[0]!.id]);
      expect(afterRestart.filter((m) => m.command.type === "check.run").map((m) => m.command.jobId)).toEqual([replacement.id]);
      const rows = await s.db.select().from(checkJobs);
      for (const kept of initial.slice(1)) {
        expect(rows.find((r) => r.id === kept.id)).toMatchObject({ state: "running", runnerId: s.runner.id });
      }
      expect(rows.find((r) => r.id === replacement.id)).toMatchObject({ state: "running", runnerId: s.runner.id });
    });
  }
});
