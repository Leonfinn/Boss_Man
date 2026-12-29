// BOS-4110 / BOS-3955: replay 26 hours of live merge-queue rows and check jobs (10 Dec 00:00 to 11 Dec 02:00 UTC, this ticket's
// own incident day) through the real dispatcher, orphan sweep included, at 1, 3 and 5 slots. The rows come in at their
// recorded times and a sweep follows each one that can change what it decides; every two hours a fresh dispatcher takes over,
// as after a restart. Verifies:
//   1. Only a merge check whose attempt was stopped or whose ticket left review is cancelled, at that moment, and every
//      other check ends by itself. On the day, the two checks stopped at 16:42 ran on for more than half an hour.
//   2. No merge check waits behind a pre-review check queued after it, outside the documented turns (the slot kept for quick
//      checks on 2 or more slots, BOS-3743's long-waiting quick check, BOS-4083's alternation on 1 slot), as in the 9–10 Dec replay.
//   3. Every queued job starts (or was stopped while it waited), through a real busy spell (5 or more waiting).
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue, MERGE_STARVE_MS, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { checkDispatcher } from "../src/services/check-dispatcher.js";
import { DEC10_JOBS, DEC10_LINE, DEC10_STOPS, type Dec10LineRow } from "./fixtures/merge-stop-10-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
afterEach(() => void vi.useRealTimers());

const RESTART_EVERY_MS = 2 * 3_600_000;
/** Live, a sweep runs every 15 seconds; here one follows each approval, attempt, "left" row and new merge check, and others at most this often. */
const SWEEP_EVERY_MS = 5 * 60_000;
const EDGES = ["approved", "attempt", "left"];

async function replay(slots: number, opts?: { dropCancelOnStop?: boolean }) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  await db.insert(settings).values([{ key: CHECK_QUEUE_MODE_KEY, value: "server" }, { key: "check_slots", value: slots }]);
  const [co] = await db.insert(companies).values({ name: `Dec10 Replay ${slots}${opts?.dropCancelOnStop ? " disconnect" : ""}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [runner] = await db.insert(runners).values({ companyId: co!.id, tokenHash: `dec10-${slots}-${Math.random()}` } as never).returning();
  const q = checkQueue(db);

  // Each job gets its own ticket, which gets its letter's rows: a letter's rebuilds then can't replace each other when a
  // different slot count moves them, and a cancel can only come from the rows.
  const ticketRows = await db
    .insert(tickets)
    .values(DEC10_JOBS.map(([who], i) => ({ companyId: co!.id, projectId: p!.id, title: `T-${who}-${i}`, number: i + 1, systemState: "review" as const })))
    .returning({ id: tickets.id, number: tickets.number });
  const ticketOf = new Map(ticketRows.map((t) => [t.number! - 1, t.id]));
  const jobs = DEC10_JOBS.map(([who, kind, scope, queued, started, finished], idx) => ({
    idx,
    who,
    kind,
    scope,
    ticketId: ticketOf.get(idx)!,
    queuedAt: Date.parse(queued),
    // How long it really ran; one that never started on the day (dropped for a newer one, or held) counts as a minute.
    durMs: started && finished ? Math.max(10_000, Date.parse(finished) - Date.parse(started)) : 60_000,
  })).sort((a, b) => a.queuedAt - b.queuedAt || a.idx - b.idx);
  // A retry keeps its first check's place, so some share a time to the millisecond and the database could take either first:
  // a millisecond between them makes every run the same.
  for (let i = 1; i < jobs.length; i++) jobs[i]!.queuedAt = Math.max(jobs[i]!.queuedAt, jobs[i - 1]!.queuedAt + 1);
  const mergeTickets = new Map<string, string[]>();
  for (const j of jobs) if (j.kind === "merge") mergeTickets.set(j.who, [...(mergeTickets.get(j.who) ?? []), j.ticketId]);

  type Job = (typeof jobs)[number];
  const waiting = new Map<string, Job>();
  const running = new Map<string, Job & { finishAt: number }>();
  const started = new Set<string>();
  const stopped = new Map<string, { job: Job; at: number; was: "queued" | "running" }>();
  const lastEdge = new Map<string, Dec10LineRow>();
  const wrongCancels: string[] = [];
  const missedCancels: string[] = [];
  const mergeWaits: string[] = [];
  let maxWaiting = 0;
  let restarts = 0;
  let lastStartedKind: Job["kind"] | null = null;

  const sent: Array<{ type: string; jobId: string }> = [];
  const runnerRunning = new Set<string>();
  const reconnectCancels: string[] = [];
  const unexpectedCancels: string[] = [];
  let connected = true;
  const fresh = () =>
    checkDispatcher(db, {
      drainPending: async () => false,
      send: (_id, command) => (connected ? (sent.push(command as never), true) : false),
      isConnected: () => connected,
      can: () => true,
      wake: async () => undefined,
    });
  let d = fresh();

  /** What the dispatcher did at `now`: the cancels, checked against the recorded rows, then the starts, checked for order. */
  const settle = async (now: number, fromReconnect = false) => {
    const open = [...waiting.keys(), ...running.keys()];
    const gone = open.length ? (await db.select({ id: checkJobs.id, state: checkJobs.state }).from(checkJobs).where(inArray(checkJobs.id, open))).filter((r) => r.state !== "queued" && r.state !== "running") : [];
    for (const { id, state } of gone) {
      const job = (waiting.get(id) ?? running.get(id))!;
      if (state !== "cancelled" || job.kind !== "merge" || lastEdge.get(job.who)?.[2] !== "left") wrongCancels.push(`${job.who} ${job.kind} ${state} at ${new Date(now).toISOString()}`);
      stopped.set(id, { job, at: now, was: running.has(id) ? "running" : "queued" });
      waiting.delete(id);
      running.delete(id);
    }
    const lateMerge = [...waiting.values()].some((w) => w.kind === "merge" && now - w.queuedAt >= MERGE_STARVE_MS);
    const kindBefore = lastStartedKind;
    for (const m of sent.splice(0)) {
      if (m.type === "check.cancel") {
        runnerRunning.delete(m.jobId);
        if (fromReconnect) {
          const s = stopped.get(m.jobId);
          if (s) reconnectCancels.push(s.job.who);
          else unexpectedCancels.push(`${m.jobId} at ${new Date(now).toISOString()}`);
        }
        continue;
      }
      if (m.type !== "check.run") continue;
      const job = waiting.get(m.jobId);
      if (!job) continue; // started and cancelled within one sweep
      if (job.kind === "pre_review") {
        const runningLong = [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;
        const keptForQuick = slots >= 2 && job.scope === "quick" && runningLong >= slots - 1;
        const longWaitingQuick = now - job.queuedAt >= QUICK_STARVE_MS;
        const mergeLifted = lateMerge && (slots >= 2 || kindBefore === "pre_review");
        if (!keptForQuick && !(longWaitingQuick && !mergeLifted))
          for (const w of waiting.values()) if (w.kind === "merge" && w.queuedAt < job.queuedAt) mergeWaits.push(`${job.who} pre_review started ahead of ${w.who} merge at ${new Date(now).toISOString()}`);
      }
      waiting.delete(m.jobId);
      running.set(m.jobId, { ...job, finishAt: now + job.durMs });
      runnerRunning.add(m.jobId);
      started.add(m.jobId);
      lastStartedKind = job.kind;
    }
    for (const j of [...waiting.values(), ...running.values()]) if (j.kind === "merge" && lastEdge.get(j.who)?.[2] === "left") missedCancels.push(`${j.who} at ${new Date(now).toISOString()}`);
    maxWaiting = Math.max(maxWaiting, waiting.size);
  };

  let j = 0;
  let l = 0;
  let lastSweep = 0;
  let nextRestart = Date.parse(DEC10_LINE[0]![1]) + RESTART_EVERY_MS;
  vi.useFakeTimers({ toFake: ["Date"] });
  while (j < jobs.length || l < DEC10_LINE.length || running.size || waiting.size) {
    const finish = [...running.entries()].sort((a, b) => a[1].finishAt - b[1].finishAt)[0];
    const now = Math.min(jobs[j]?.queuedAt ?? Infinity, l < DEC10_LINE.length ? Date.parse(DEC10_LINE[l]![1]) : Infinity, finish?.[1].finishAt ?? Infinity);
    if (now === Infinity) break; // jobs wait and nothing runs: `never started` below reports them
    vi.setSystemTime(now);
    if (now >= nextRestart) {
      nextRestart += RESTART_EVERY_MS;
      restarts++;
      d = fresh();
      await d.onHello(runner!.id, [...runnerRunning], slots, new Date(now));
      await settle(now, true);
      if (running.size) await db.update(checkJobs).set({ lastOutputAt: new Date(now) }).where(eq(checkJobs.state, "running"));
      await d.sweep(new Date(now));
      await settle(now);
    }
    if (finish && finish[1].finishAt === now && running.has(finish[0])) {
      running.delete(finish[0]);
      runnerRunning.delete(finish[0]);
      await d.onDone(runner!.id, { jobId: finish[0], commit: `c-${finish[1].idx}`, exitCode: 0, timedOut: false, tail: "" });
      await settle(now);
    }
    // Only a row of a ticket with an open merge check, or a new merge check, can change what the sweep decides.
    let sweep = false;
    let arrived = false;
    let stopWhileDisconnected = false;
    for (; l < DEC10_LINE.length && Date.parse(DEC10_LINE[l]![1]) === now; l++) {
      const row = DEC10_LINE[l]!;
      const [who, at, event, to] = row;
      if (EDGES.includes(event)) lastEdge.set(who, row);
      const ids = mergeTickets.get(who);
      if (!ids) continue;
      if (opts?.dropCancelOnStop && event === "left" && [...running.values()].some((o) => o.kind === "merge" && o.who === who)) {
        stopWhileDisconnected = true;
      }
      sweep ||= (EDGES.includes(event) || now - lastSweep >= SWEEP_EVERY_MS) && [...waiting.values(), ...running.values()].some((o) => o.kind === "merge" && o.who === who);
      await db.insert(activity).values(ids.map((ticketId) => ({ companyId: co!.id, ticketId, kind: "merge_line", summary: event, detail: { event, ...(to ? { to } : {}) }, at: new Date(at) })));
      // A stopped merge's ticket stays in review; one that left review comes back with its next approval or attempt.
      if (EDGES.includes(event) && to !== "cancelled") await db.update(tickets).set({ systemState: event === "left" ? "in_progress" : "review" }).where(inArray(tickets.id, ids));
    }
    for (; jobs[j]?.queuedAt === now; j++) {
      const n = jobs[j]!;
      const { job } = await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId: n.ticketId, kind: n.kind, scope: n.scope, commit: `c-${n.idx}`, tree: `t-${n.idx}`, priority: 1, placeAt: new Date(now) });
      waiting.set(job.id, n);
      arrived = true;
      sweep ||= n.kind === "merge";
    }
    maxWaiting = Math.max(maxWaiting, waiting.size);
    if (sweep) {
      lastSweep = now;
      // The running checks print as they go, so the no-output rule has nothing to say.
      if (running.size) await db.update(checkJobs).set({ lastOutputAt: new Date(now) }).where(eq(checkJobs.state, "running"));
      if (stopWhileDisconnected) connected = false;
      await d.sweep(new Date(now));
      await settle(now);
      if (stopWhileDisconnected) {
        connected = true;
        await d.onHello(runner!.id, [...runnerRunning], slots, new Date(now));
        await settle(now, true);
      }
    } else if (arrived) {
      await d.pump();
      await settle(now);
    }
  }
  vi.useRealTimers();
  const neverStarted = [...waiting.values()].map((w) => w.who);
  return { total: jobs.length, started, stopped: [...stopped.entries()].map(([id, s]) => ({ id, who: s.job.who, at: s.at, was: s.was })), neverStarted, wrongCancels, missedCancels, mergeWaits, maxWaiting, restarts, reconnectCancels, unexpectedCancels, runnerStillRunning: [...runnerRunning] };
}

describe("26h live merge-queue replay of 10 Dec through the orphan sweep (BOS-4110 / BOS-3955)", () => {
  for (const slots of [1, 3, 5]) {
    it(`at ${slots} slot(s): only checks of stopped or left merges are cancelled, every other job runs, and no merge waits behind a later pre-review check`, async () => {
      const r = await replay(slots);
      expect(r.wrongCancels).toEqual([]);
      expect(r.missedCancels).toEqual([]);
      expect(r.unexpectedCancels).toEqual([]);
      expect(r.mergeWaits).toEqual([]);
      expect(r.neverStarted).toEqual([]);
      expect(r.runnerStillRunning).toEqual([]);
      const stoppedWaiting = r.stopped.filter((s) => s.was === "queued" && !r.started.has(s.id)).length;
      expect(r.started.size + stoppedWaiting).toBe(r.total);
      expect(r.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(r.restarts).toBeGreaterThanOrEqual(12);
      // The day's two stops, at the second they were asked for. With 1 or 3 slots the backlog still holds both checks, and
      // AT's, which left review later; with 5, T's is running and the other two have already passed.
      const [t, m] = DEC10_STOPS.map((s) => Date.parse(s.at));
      expect(r.stopped.map(({ who, at, was }) => ({ who, at, was }))).toEqual(
        slots === 5
          ? [{ who: "T", at: t, was: "running" }]
          : [{ who: "T", at: t, was: "queued" }, { who: "M", at: m, was: "queued" }, { who: "AT", at: Date.parse("2026-12-11T01:32:57.066Z"), was: "queued" }],
      );
      // About 1,300 events through a real database: 15 to 40 s each on the busy runner, and GitHub is up to 5 times slower.
    }, 300_000);
  }

  it("at 5 slots, when the runner is disconnected during the 16:42 stop, onHello sends check.cancel on reconnect without disturbing running checks (BOS-4839 / BOS-3955)", async () => {
    const r = await replay(5, { dropCancelOnStop: true });
    expect(r.wrongCancels).toEqual([]);
    expect(r.missedCancels).toEqual([]);
    expect(r.unexpectedCancels).toEqual([]);
    expect(r.mergeWaits).toEqual([]);
    expect(r.neverStarted).toEqual([]);
    expect(r.reconnectCancels).toEqual(["T"]);
    expect(r.runnerStillRunning).toEqual([]);
    const stoppedWaiting = r.stopped.filter((s) => s.was === "queued" && !r.started.has(s.id)).length;
    expect(r.started.size + stoppedWaiting).toBe(r.total);
    expect(r.restarts).toBeGreaterThanOrEqual(12);
  }, 300_000);
});
