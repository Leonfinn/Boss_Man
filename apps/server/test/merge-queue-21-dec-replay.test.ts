// BOS-4520 / BOS-3955: the committed 21 Dec fixture (test/fixtures/merge-line-21-dec.ts, exported from merge_line_records,
// ids as letters, no names or host details) replayed through the check queue at 1, 3 and 5 slots and through the merge queue's
// failure decision at 1, 3 and 5 seats.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { MergeTrain, resetTrains } from "../src/services/merge-train.js";
import { mainTouchesTests } from "../src/services/main-rerun.js";
import { DEC21_CHECK_JOBS, DEC21_INCIDENT, DEC21_LINE } from "./fixtures/merge-line-21-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

describe("21 Dec fixture: the 18:02 incident and its old timings", () => {
  it("reproduces the old wait: head failed 18:02:31, re-ran queued 18:41:27 and failed 18:44:30, stacked restarted 18:44:31-38", () => {
    // test-clock-ok: these times only read rows out of the recorded 21 Dec fixture; they are never compared with the clock.
    expect(DEC21_LINE.length).toBe(98);
    expect(DEC21_CHECK_JOBS.length).toBe(21);
    expect(DEC21_INCIDENT.stacked).toHaveLength(3);
    expect(DEC21_INCIDENT.slots).toBe(5);
    expect(DEC21_INCIDENT.firstFailureAt).toBe("2026-12-21T18:02:31.727Z");
    expect(DEC21_INCIDENT.headRerunQueuedAt).toBe("2026-12-21T18:41:27.572Z");
    expect(DEC21_INCIDENT.headLeftAt).toBe("2026-12-21T18:44:30.916Z");
    expect(DEC21_INCIDENT.headRerunRowAt).toBe("2026-12-21T18:44:30.803Z");
    expect(DEC21_INCIDENT.restackedAt.every((at) => at > DEC21_INCIDENT.headLeftAt && at < "2026-12-21T18:44:39Z")).toBe(true);
    const waited = Date.parse(DEC21_INCIDENT.restackedAt[0]!) - Date.parse(DEC21_INCIDENT.firstFailureAt);
    expect(waited).toBeGreaterThan(40 * 60_000);
    // The head's check job ran from 17:58:22 to 18:02:31, then was queued again at 18:41:27: the one re-run the fix skips.
    const headJobs = DEC21_CHECK_JOBS.filter((j) => j.who === DEC21_INCIDENT.head && j.kind === "merge");
    expect(headJobs.map((j) => [j.queued, j.outcome])).toEqual([
      ["2026-12-21T17:30:34.960Z", "failed"],
      ["2026-12-21T18:41:27.566Z", "failed"],
    ]);
  });
});

async function replayCheckQueue(slots: number) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Replay Co ${slots}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Main" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();
  const q = checkQueue(db);
  await q.setSlots(slots);

  const letters = [...new Set(DEC21_CHECK_JOBS.map((r) => r.who))];
  const ticketByLetter = new Map<string, string>();
  for (let i = 0; i < letters.length; i++) {
    const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `Job ${letters[i]}`, number: i + 1, assigneeAgentId: dev!.id }).returning();
    ticketByLetter.set(letters[i]!, t!.id);
  }

  type Running = { jobId: string; kind: "merge" | "pre_review"; finishAt: number };
  type QueuedMeta = { jobId: string; kind: "merge" | "pre_review"; queuedAt: number; durMs: number };
  const running: Running[] = [];
  const waiting = new Map<string, QueuedMeta>();
  const startedJobs = new Set<string>();
  const violations: string[] = [];
  let maxWaiting = 0;

  const jobs = DEC21_CHECK_JOBS.map((row, idx) => ({
    idx,
    ticketId: ticketByLetter.get(row.who)!,
    kind: row.kind,
    scope: row.scope,
    queuedAt: Date.parse(row.queued),
    durMs: row.started ? Math.max(10, Date.parse(row.finished) - Date.parse(row.started)) : 0,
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
          for (const w of waiting.values()) if (w.kind === "merge" && w.queuedAt < meta.queuedAt) violations.push(`pre ${new Date(meta.queuedAt).toISOString()} ahead of merge ${new Date(w.queuedAt).toISOString()} at ${new Date(nowMs).toISOString()}`);
        }
      }
      waiting.delete(c.id);
      startedJobs.add(c.id);
      running.push({ jobId: c.id, kind: meta.kind, finishAt: nowMs + meta.durMs });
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
        const j = jobs[nextIdx++]!;
        const { job } = await q.enqueue({
          companyId: co!.id,
          projectId: p!.id,
          ticketId: j.ticketId,
          kind: j.kind,
          scope: j.scope,
          commit: `c-${j.idx}`,
          tree: `t-${j.idx}`,
          command: `pnpm test ${j.idx}`,
          priority: 1,
          placeAt: new Date(j.queuedAt),
        });
        waiting.set(job.id, { jobId: job.id, kind: j.kind, queuedAt: j.queuedAt, durMs: j.durMs });
      }
      if (waiting.size > maxWaiting) maxWaiting = waiting.size;
      if (running.length < slots) await claimAt(nowMs);
    }
  }
  const all = await db.select({ id: checkJobs.id, state: checkJobs.state }).from(checkJobs).where(eq(checkJobs.companyId, co!.id));
  const live = all.filter((j) => j.state !== "cancelled");
  return { total: jobs.length, nonCancelled: live.length, unstarted: live.filter((j) => !startedJobs.has(j.id)).length, violations, maxWaiting };
}

describe("21 Dec check queue replay (BOS-3955)", () => {
  for (const slots of [1, 3, 5]) {
    it(`${slots} slot${slots > 1 ? "s" : ""}: every queued job starts and no merge check waits behind a later-queued pre-review check`, async () => {
      const res = await replayCheckQueue(slots);
      expect(res.total).toBe(DEC21_CHECK_JOBS.length);
      // Every job the queue kept (not cancelled as superseded) must have started: none is stranded in the queue.
      expect(res.nonCancelled).toBeGreaterThan(15);
      expect(res.unstarted).toBe(0);
      expect(res.violations).toEqual([]);
      expect(res.maxWaiting).toBeGreaterThan(0);
    }, 30_000);
  }
});

/**
 * Replay the fixture's incident through the merge train's own attribution and the BOS-4520 decision:
 * the head fails its check on a test main's new commits don't touch, with no member ahead; it is sent back at once (no re-run),
 * and the tickets stacked behind it are restarted without it (stale members restack; waiting members take a fresh seat).
 */
function replayIncident(slots: number) {
  const tr = new MergeTrain({ seats: () => slots, now: () => 0, unprovenCap: () => slots });
  const head = DEC21_INCIDENT.head;
  const stacked = DEC21_INCIDENT.stacked;
  [head, ...stacked].forEach((id, i) => tr.join(id, { priority: 1, place: i + 1 }));
  for (const id of [head, ...stacked]) tr.seated(id);
  const seatedBefore = tr.seatedIds();
  let prev: string | null = null;
  let n = 0;
  for (const m of tr.list()) {
    const commit = `c${++n}`;
    tr.prepared(m.ticketId, { base: prev ?? "main", commit, tree: `t${n}`, onMain: prev === null });
    prev = commit;
  }
  // The head's check fails. Nothing is ahead of it, so the failure stands; main's new commits touch no failing test.
  tr.failed(head);
  const verdict = tr.failure(head);
  const untouched = !mainTouchesTests([], ["apps/site/test/site.test.ts"]);
  let reruns = 0;
  if (verdict === "stands" && untouched) {
    tr.leave(head);
  } else if (verdict === "stands") {
    // Today's path: the one automatic re-run.
    reruns++;
    tr.rerun(head);
  }
  const behind = stacked.map((id) => {
    if (tr.queue().includes(id)) {
      const seated = tr.seated(id);
      return { id, outcome: seated ? "fresh seat" : "still waiting" };
    }
    if (tr.seatedIds().includes(id)) {
      const why = tr.stale(id);
      if (why) {
        tr.restack(id);
        return { id, outcome: "restacked", why };
      }
      return { id, outcome: "seated unchanged" };
    }
    return { id, outcome: "gone" };
  });
  return { verdict, untouched, reruns, seatedBefore, hasHead: tr.seatedIds().includes(head), behind };
}

describe("21 Dec incident replay through the merge train rules (BOS-4520)", () => {
  for (const slots of [1, 3, 5]) {
    it(`${slots} seat${slots > 1 ? "s" : ""}: the failed head is sent back on its first failure, no re-run, and the stack restarts without it`, () => {
      const r = replayIncident(slots);
      expect(r.verdict).toBe("stands");
      expect(r.untouched).toBe(true);
      expect(r.reruns).toBe(0);
      expect(r.hasHead).toBe(false);
      expect(r.behind.some((b) => b.outcome === "gone")).toBe(false);
      const restacked = r.behind.filter((b) => b.outcome === "restacked").length;
      if (slots === 5) {
        // All four were seated: the three checks stacked on the head all restack at once (the live incident had 5 slots).
        expect(r.seatedBefore).toHaveLength(4);
        expect(restacked).toBe(3);
      } else if (slots === 3) {
        expect(r.seatedBefore).toHaveLength(3);
        expect(restacked).toBe(2);
        expect(r.behind.filter((b) => b.outcome === "fresh seat").length).toBe(1);
      } else {
        expect(r.seatedBefore).toHaveLength(1);
        expect(restacked).toBe(0);
        expect(r.behind.filter((b) => b.outcome === "fresh seat").length).toBe(1);
      }
    });
  }
});
