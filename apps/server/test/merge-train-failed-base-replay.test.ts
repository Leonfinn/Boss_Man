// BOS-4550 under the BOS-3955 replay rule: the 24-hour live window of 21-22 Dec 2026 (fixtures/merge-line-21-22-dec.ts, ids as
// letters, no names, commits, notes or reasons; 5+ tickets waiting for a place at once), which includes the 22 Dec 10:43-11:33
// incident, replayed through the merge train at 1, 3 and 5 seats; plus the 15-16 Dec live check line through the real queue at
// 1, 3 and 5 slots.
//
// The merge-line replay plays the train's side from the rows as merge-train-ci-replay.test.ts does: a "train" hold starting is a
// join, a hold ending asks for a seat, a check pass/fail marks the member, rerun and restacked act on it, and merged/left take it
// out (landed as head, else left). Every row lets waiting landings poll and stale members restack and prepare again.
//
// What it checks, at every row:
// - while a seated member's check has failed and is still waiting on a member ahead, no new ticket is seated behind it;
// - no member is prepared on that failed member's commit (or keeps a passed check on it);
// - no ticket is stranded in the seat wait;
// and the check line: every queued job starts, and no merge check waits behind a later-queued pre-review check.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { MergeTrain, resetTrains } from "../src/services/merge-train.js";
import { DEC16_CHECK_JOBS } from "./fixtures/merge-line-15-16-dec.js";
import { REPLAY_ROWS, REPLAY_WINDOW } from "./fixtures/merge-line-21-22-dec.js";

type Result = { rows: number; joined: number; stranded: string[]; violations: string[]; failedWaitRows: number; joinsWhileFailed: number };

function replay(seats: number, rowsIn: Array<{ who: string; at: string; event: string; hold?: string; passed?: boolean }> = REPLAY_ROWS): Result {
  const clock = { t: 0 };
  const tr = new MergeTrain({ seats: () => seats, now: () => clock.t, unprovenCap: () => seats });
  let n = 0;
  let main = "main-0";
  const prepared = new Map<string, { base: string; commit: string }>();
  const places = new Map<string, number>();
  const joined = new Set<string>();
  const seatedEver = new Set<string>();
  const outWhileWaiting = new Set<string>();
  const violations: string[] = [];
  let failedWaitRows = 0;
  let joinsWhileFailed = 0;
  let rows = 0;
  const present = (id: string) => tr.seatedIds().includes(id) || tr.queue().includes(id);
  const failedWaiting = () => tr.list().filter((m) => m.status === "failed" && tr.failure(m.ticketId) === "wait");

  /** Seats waiting tickets, restacks stale members and prepares every member that has no commit. */
  const settle = () => {
    const failed = failedWaiting();
    if (failed.length) failedWaitRows++;
    const idsBefore = new Set(tr.seatedIds());
    for (const id of tr.queue()) tr.seated(id);
    if (failed.length) {
      const added = tr.seatedIds().filter((id) => !idsBefore.has(id));
      if (added.length) violations.push(`seated ${added.join(",")} behind failed waiting ${failed.map((m) => m.ticketId).join(",")}`);
    }
    const ids = tr.seatedIds();
    for (const id of ids) seatedEver.add(id);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      if (prepared.has(id) && tr.stale(id)) {
        tr.restack(id);
        prepared.delete(id);
      }
      if (prepared.has(id)) continue;
      const b = tr.baseFor(id);
      if (b.wait) continue;
      const base = b.base ?? main;
      const commit = `c-${++n}`;
      tr.prepared(id, { base, commit, tree: `t-${commit}`, onMain: b.base === null });
      prepared.set(id, { base, commit });
    }
    const stillFailed = failedWaiting();
    if (stillFailed.length) {
      const failedCommits = new Set(stillFailed.map((m) => prepared.get(m.ticketId)?.commit).filter(Boolean));
      for (const id of tr.seatedIds()) {
        if (stillFailed.some((m) => m.ticketId === id)) continue;
        const p = prepared.get(id);
        if (p && failedCommits.has(p.base)) violations.push(`${id} is based on failed waiting member's commit`);
      }
    }
  };

  const out = (id: string) => {
    if (!present(id)) return;
    if (tr.queue().includes(id)) outWhileWaiting.add(id);
    if (tr.isHead(id)) {
      tr.landed(id);
      main = prepared.get(id)?.commit ?? `main-${++n}`;
    } else tr.leave(id);
    prepared.delete(id);
  };

  for (const row of rowsIn) {
    clock.t = Date.parse(row.at);
    rows++;
    const seated = tr.seatedIds().includes(row.who);
    if (row.event === "hold_started" && row.hold === "train" && !present(row.who)) {
      if (failedWaiting().length) joinsWhileFailed++;
      if (!places.has(row.who)) places.set(row.who, clock.t);
      tr.join(row.who, { priority: 1, place: places.get(row.who)! });
      joined.add(row.who);
    } else if (row.event === "hold_ended" && row.hold === "train" && present(row.who)) {
      tr.seated(row.who);
    } else if (row.event === "check_started" && seated && prepared.has(row.who)) {
      tr.checkStarted(row.who, prepared.get(row.who)!.commit);
    } else if (row.event === "check_ended" && seated && prepared.has(row.who) && row.passed === true) {
      tr.passed(row.who);
    } else if (row.event === "check_ended" && seated && prepared.has(row.who) && row.passed === false) {
      tr.failed(row.who);
    } else if (row.event === "rerun" && seated) {
      tr.rerun(row.who);
    } else if (row.event === "restacked" && seated && prepared.has(row.who)) {
      tr.restack(row.who);
      prepared.delete(row.who);
    } else if (row.event === "merged" || row.event === "left" || row.event === "attempt_failed") {
      out(row.who);
    }
    settle();
  }
  for (let guard = 0; tr.size && guard < 5000; guard++) {
    settle();
    const head = tr.seatedIds()[0];
    if (!head) {
      const q = tr.queue();
      if (!q.length) break;
      tr.seated(q[0]!);
      continue;
    }
    if (prepared.has(head)) tr.passed(head);
    out(head);
  }
  const stranded = [...joined].filter((id) => !seatedEver.has(id) && !outWhileWaiting.has(id));
  return { rows, joined: joined.size, stranded, violations, failedWaitRows, joinsWhileFailed };
}

describe("merge train: 24h live merge-line replay through the failed-member rule (BOS-4550, BOS-3955)", () => {
  it("the fixture is the full 24h busy window it says: 5 or more tickets waiting at once", () => {
    expect(Date.parse(REPLAY_WINDOW.to) - Date.parse(REPLAY_WINDOW.from)).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
    expect(REPLAY_ROWS.length).toBeGreaterThan(500);
    const inTrain = new Set<string>();
    let peak = 0;
    for (const row of REPLAY_ROWS) {
      if (row.event === "hold_started" && row.hold === "train") inTrain.add(row.who);
      if ((row.event === "hold_ended" && row.hold === "train") || row.event === "merged" || row.event === "left") inTrain.delete(row.who);
      if (inTrain.size > peak) peak = inTrain.size;
    }
    expect(peak).toBeGreaterThanOrEqual(5);
  });

  for (const seats of [1, 3, 5]) {
    it(`${seats} seat${seats > 1 ? "s" : ""}: nobody seats or builds on a failed member waiting ahead, and nobody is stranded`, () => {
      const r = replay(seats);
      expect(r.rows).toBe(REPLAY_ROWS.length);
      expect(r.joined).toBeGreaterThan(20);
      expect(r.violations).toEqual([]);
      expect(r.stranded).toEqual([]);
      if (seats > 1) {
        // The live incident is in the rows: a failed member waits ahead while new tickets join.
        expect(r.failedWaitRows).toBeGreaterThan(0);
        expect(r.joinsWhileFailed).toBeGreaterThan(0);
      }
      if (process.env.REPLAY_REPORT) console.info(JSON.stringify({ seats, ...r, stranded: r.stranded.length, violations: r.violations.length }));
    });
  }
});

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

async function replayQueue(slots: number) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Replay Co ${slots}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Main" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();
  const q = checkQueue(db);
  await q.setSlots(slots);
  const ticketIds = (
    await db
      .insert(tickets)
      .values(
        DEC16_CHECK_JOBS.map((row, i) => ({
          companyId: co!.id,
          projectId: p!.id,
          title: `Job ${row.who}-${i}`,
          number: i + 1,
          assigneeAgentId: dev!.id,
        })),
      )
      .returning({ id: tickets.id })
  ).map((t) => t.id);
  type Running = { jobId: string; kind: "merge" | "pre_review"; finishAt: number };
  type QueuedMeta = { jobId: string; kind: "merge" | "pre_review"; queuedAt: number };
  const running: Running[] = [];
  const waiting = new Map<string, QueuedMeta>();
  const startedJobs = new Set<string>();
  let violations = 0;
  let maxWaiting = 0;
  const jobs = DEC16_CHECK_JOBS.map((row, idx) => ({
    idx,
    ticketId: ticketIds[idx]!,
    kind: row.kind,
    scope: row.scope,
    queuedAt: Date.parse(row.queued),
    durMs: row.durMs,
  })).sort((a, b) => a.queuedAt - b.queuedAt || a.idx - b.idx);
  let nextIdx = 0;
  const claimAt = async (nowMs: number) => {
    const claimed = await q.claimNext(null, new Date(nowMs), co!.id);
    for (const c of claimed) {
      const meta = waiting.get(c.id);
      if (!meta) continue;
      if (meta.kind === "pre_review") {
        const runningMerges = running.filter((r) => r.kind === "merge").length;
        const reservedForQuick = slots >= 2 && runningMerges >= slots - 1;
        const singleSlotStarvedQuick = slots === 1 && nowMs - meta.queuedAt >= QUICK_STARVE_MS;
        if (!reservedForQuick && !singleSlotStarvedQuick) {
          for (const w of waiting.values()) {
            if (w.kind === "merge" && w.queuedAt < meta.queuedAt) violations++;
          }
        }
      }
      waiting.delete(c.id);
      startedJobs.add(c.id);
      const src = jobs.find((x) => x.ticketId === c.ticketId)!;
      running.push({ jobId: c.id, kind: meta.kind, finishAt: nowMs + src.durMs });
    }
    if (waiting.size > maxWaiting) maxWaiting = waiting.size;
  };
  while (nextIdx < jobs.length || running.length > 0) {
    const nextArrival = nextIdx < jobs.length ? jobs[nextIdx]!.queuedAt : Infinity;
    let nextFinish = Infinity;
    for (const r of running) if (r.finishAt < nextFinish) nextFinish = r.finishAt;
    if (nextFinish <= nextArrival) {
      const nowMs = nextFinish;
      for (let i = running.length - 1; i >= 0; i--) {
        if (running[i]!.finishAt <= nowMs) {
          const done = running.splice(i, 1)[0]!;
          await db.update(checkJobs).set({ state: "passed", endedAt: new Date(nowMs) }).where(eq(checkJobs.id, done.jobId));
        }
      }
      await claimAt(nowMs);
    } else {
      const nowMs = nextArrival;
      while (nextIdx < jobs.length && jobs[nextIdx]!.queuedAt <= nowMs) {
        const j = jobs[nextIdx]!;
        nextIdx++;
        const { job } = await q.enqueue({
          companyId: co!.id,
          projectId: p!.id,
          ticketId: j.ticketId,
          kind: j.kind,
          scope: j.scope,
          commit: `c-${j.idx}`,
          tree: `t-${j.idx}`,
          command: "pnpm test",
          priority: 1,
          placeAt: new Date(j.queuedAt),
        });
        waiting.set(job.id, { jobId: job.id, kind: j.kind, queuedAt: j.queuedAt });
      }
      if (waiting.size > maxWaiting) maxWaiting = waiting.size;
      if (running.length < slots) await claimAt(nowMs);
    }
  }
  return { total: jobs.length, started: startedJobs.size, violations, maxWaiting };
}

describe("24h live check-queue replay (15-16 Dec, BOS-4550, BOS-3955)", () => {
  it("the fixture is the busy live check line it says: 5 or more jobs waiting at once", () => {
    expect(DEC16_CHECK_JOBS.length).toBeGreaterThan(100);
  });
  for (const slots of [1, 3, 5]) {
    it(`${slots} slot${slots > 1 ? "s" : ""}: every queued job starts and no merge check waits behind a later-queued pre-review check`, async () => {
      const res = await replayQueue(slots);
      expect(res.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(res.started).toBe(res.total);
      expect(res.violations).toBe(0);
    }, 30_000);
  }
});
