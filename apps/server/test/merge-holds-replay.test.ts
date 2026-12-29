// BOS-3955 / BOS-3925: replay of the anonymised 24h+ live check_jobs and merge_line hold/takeover window (7-8 Dec 2026)
// across 1, 3 and 5 slots. Asserts:
//   1. Every queued job starts (at 1, 3 and 5 slots).
//   2. No merge check ever waits behind a pre-review check that queued after it (at 1, 3 and 5 slots).
//   3. Every hold kind seen in the 24h window (sign_off, card, quick_check, waits_on) plus review_hold and release_window
//      is stopped by refuseIfHeld(..., { beforePush: true }), keeps its hold across takeovers, and releases once cleared.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, companies, decisions, projects, reviewHolds, settings, ticketDependencies, tickets } from "../src/db/schema.js";
import { checkQueue, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { resetTrains } from "../src/services/merge-train.js";
import { createHold, mergeHolds, mergeWaits } from "../src/services/review-holds.js";
import { isSignoffPending, ReviewHeldError } from "../src/services/review-common.js";
import { reviewContext, type ReviewDeps } from "../src/services/review-ctx.js";
import { RELEASE_WINDOW_LIMIT_MS, readWindowState, recordDocsRecordChange, releaseWindowHold, releaseWindowKey, releaseWindowService, type ReleaseWindowState } from "../src/services/release-window.js";
import type { WorkflowJob, WorkflowRun } from "../src/services/git-hosts.js";
import { DEC7_CHECK_JOBS, DEC7_HOLD_EVENTS } from "./fixtures/merge-line-7-dec.js";
import { DEC25_CHECK_JOBS, DEC25_LINE } from "./fixtures/merge-line-24-25-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

type QueueReplayRow = { who: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; queued: string; durMs?: number; started?: string | null; finished?: string | null };

async function replayQueue(slots: number, rows: QueueReplayRow[] = DEC7_CHECK_JOBS) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Replay Co ${slots} ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Main" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();
  const q = checkQueue(db);
  await q.setSlots(slots);

  // Pre-create one ticket per queued job so same-letter retries from the 24h window do not cancel each other in-flight.
  const ticketIds = (
    await db
      .insert(tickets)
      .values(
        rows.map((row, i) => ({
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

  const jobs = rows.map((row, idx) => ({
    idx,
    ticketId: ticketIds[idx]!,
    kind: row.kind,
    scope: row.scope,
    queuedAt: Date.parse(row.queued),
    durMs: row.durMs ?? (row.started && row.finished ? Math.max(10, Date.parse(row.finished) - Date.parse(row.started)) : 0),
  })).sort((a, b) => a.queuedAt - b.queuedAt || a.idx - b.idx);

  let nextIdx = 0;

  const claimAt = async (nowMs: number) => {
    const claimed = await q.claimNext(null, new Date(nowMs), co!.id);
    for (const c of claimed) {
      const meta = waiting.get(c.id);
      if (!meta) continue;
      // Invariant: when a merge slot is eligible (not reserved for quick checks under BOS-1435 at slots >= 2 when
      // slots-1 merges are already running, and not a 1-slot BOS-3743 starved-quick turn), no merge check waits
      // behind a pre-review check that queued after it.
      if (meta.kind === "pre_review") {
        const runningMerges = running.filter((r) => r.kind === "merge").length;
        const reservedForQuick = slots >= 2 && runningMerges >= slots - 1;
        const singleSlotStarvedQuick = slots === 1 && nowMs - meta.queuedAt >= QUICK_STARVE_MS;
        if (!reservedForQuick && !singleSlotStarvedQuick) {
          for (const w of waiting.values()) {
            if (w.kind === "merge" && w.queuedAt < meta.queuedAt) {
              violations++;
            }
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
      // Finish all jobs completing at or before nowMs.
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

describe("24h live queue replay (BOS-3955)", () => {
  for (const slots of [1, 3, 5]) {
    it(`replays all ${DEC7_CHECK_JOBS.length} live jobs with ${slots} slot(s): every job starts and no merge waits behind a later-queued pre-review check`, async () => {
      const r = await replayQueue(slots);
      expect(r.started).toBe(r.total);
      expect(r.violations).toBe(0);
    }, 60_000);
  }
});

describe("24h live hold & takeover replay through refuseIfHeld beforePush (BOS-3925, BOS-3955)", () => {
  it("replays every live hold event and takeover, holding before push and releasing cleanly once cleared", async () => {
    const { db } = await shared;
    await db.delete(checkJobs);
    await db.delete(settings);
    const [co] = await db.insert(companies).values({ name: "Hold Replay Co" }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Main" }).returning();
    const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();
    const [rev] = await db.insert(agents).values({ companyId: co!.id, name: "Reviewer", role: "worker", agentKind: "claude", title: "Reviewer" }).returning();

    const makeCtx = () => reviewContext(db, {} as ReviewDeps);
    let rctx = makeCtx();

    const [blocker] = await db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "Blocker", number: 900, assigneeAgentId: dev!.id, systemState: "in_progress" })
      .returning();

    // BOS-4157: a half-made release window holds workflow-file and docs-record changes through the same live rows and
    // takeovers, and releases them once a Release succeeds (the window closes).
    const now = new Date();
    const wState: ReleaseWindowState = {
      record: "b".repeat(40),
      seen: true,
      checkedAt: now.toISOString(),
      open: {
        record: "b".repeat(40),
        openedAt: now.toISOString(),
        closesBy: new Date(now.getTime() + RELEASE_WINDOW_LIMIT_MS).toISOString(),
        halfMade: { runId: 12, url: "https://github.example.com/runs/12", version: "0.1.0-beta.5", failedAt: now.toISOString() },
      },
    };
    await db.insert(settings).values({ key: releaseWindowKey(p!.id), value: wState }).onConflictDoUpdate({ target: settings.key, set: { value: wState } });
    const heldByWindow = async (title: string, diffFiles: string[], docsRecord = false) => {
      const [t] = await db
        .insert(tickets)
        .values({ companyId: co!.id, projectId: p!.id, title, number: 910 + diffFiles.length + (docsRecord ? 1 : 0), assigneeAgentId: dev!.id, systemState: "review", diffFiles })
        .returning();
      await db.insert(activity).values({ companyId: co!.id, ticketId: t!.id, kind: "merge_line", summary: "Merge line: approved", detail: { event: "approved", by: "Reviewer" } });
      if (docsRecord) await recordDocsRecordChange(db, t!.id, true);
      return t!.id;
    };
    const wfId = await heldByWindow("Workflow held", [".github/workflows/ci.yml"]);
    const docsId = await heldByWindow("Docs record held", ["CHANGELOG.md"], true);

    let seq = 1;
    const heldTickets: Array<{ id: string; kind: string; clear: () => Promise<void> }> = [];
    let takeovers = 0;

    for (const ev of DEC7_HOLD_EVENTS) {
      if (ev.event === "takeover") {
        // Simulate server restart/takeover: drop in-memory context and construct a fresh one on the same DB.
        rctx = makeCtx();
        takeovers++;
        // Every still-held ticket remains held after takeover.
        for (const h of heldTickets) {
          expect((await mergeHolds(db, h.id)).length).toBeGreaterThan(0);
        }
        for (const id of [wfId, docsId]) {
          expect((await mergeHolds(db, id)).some((h) => h.kind === "release_window")).toBe(true);
          expect(await rctx.refuseIfHeld(id, { beforePush: true }).catch((e) => e)).toBeInstanceOf(ReviewHeldError);
        }
        continue;
      }

      const [t] = await db
        .insert(tickets)
        .values({ companyId: co!.id, projectId: p!.id, title: `Held ${ev.who}-${seq}`, number: seq++, assigneeAgentId: dev!.id, systemState: "review", diffFiles: ["src/a.ts"] })
        .returning();
      await db.insert(activity).values({ companyId: co!.id, ticketId: t!.id, kind: "merge_line", summary: "Merge line: approved", detail: { event: "approved", by: "Reviewer" } });

      let clear: () => Promise<void>;
      if (ev.hold === "sign_off") {
        const [card] = await db
          .insert(decisions)
          .values({ companyId: co!.id, kind: "question", raisedByAgentId: null, question: "Merge it?", options: ["Approve and merge", "Send it back"], recommendedOption: "Approve and merge", context: { type: "risk_review", ticketId: t!.id, head: "a".repeat(40) } })
          .returning();
        clear = async () => {
          await db.update(decisions).set({ status: "answered", answer: "Approve and merge" }).where(eq(decisions.id, card!.id));
        };
      } else if (ev.hold === "card") {
        const [card] = await db
          .insert(decisions)
          .values({ companyId: co!.id, kind: "question", raisedByAgentId: rev!.id, question: "Hold merge?", options: ["Yes", "No"], recommendedOption: "Yes", context: { type: "question", holdsMerge: true } })
          .returning();
        await db.insert(ticketDependencies).values({ blockedTicketId: t!.id, blockerDecisionId: card!.id });
        clear = async () => {
          await db.update(decisions).set({ status: "answered", answer: "Yes" }).where(eq(decisions.id, card!.id));
        };
      } else if (ev.hold === "quick_check") {
        const [job] = await db
          .insert(checkJobs)
          .values({ companyId: co!.id, projectId: p!.id, ticketId: t!.id, kind: "pre_review", scope: "quick", commit: "d".repeat(40), tree: `tree-qc-${seq}`, state: "running", requestedBy: dev!.id })
          .returning();
        clear = async () => {
          await db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.id, job!.id));
          await db.update(reviewHolds).set({ status: "released", closedAt: new Date(), closedBy: "Boss Man" }).where(and(eq(reviewHolds.ticketId, t!.id), eq(reviewHolds.status, "open")));
        };
      } else {
        await db.insert(ticketDependencies).values({ blockedTicketId: t!.id, blockerTicketId: blocker!.id, until: "merged" });
        clear = async () => {
          await db.delete(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, t!.id));
          await db.update(reviewHolds).set({ status: "released", closedAt: new Date(), closedBy: "Boss Man" }).where(and(eq(reviewHolds.ticketId, t!.id), eq(reviewHolds.status, "open")));
        };
      }

      const err = await rctx.refuseIfHeld(t!.id, { beforePush: true }).catch((e) => e);
      if (ev.hold === "sign_off") {
        expect(isSignoffPending(err)).toBe(true);
      } else {
        expect(err).toBeInstanceOf(ReviewHeldError);
      }
      if (ev.hold === "waits_on") {
        expect((err as Error).message).not.toMatch(/nothing was checked|check didn't run/i);
        expect((err as Error).message).toMatch(/nothing was pushed/i);
      }
      heldTickets.push({ id: t!.id, kind: ev.hold, clear });
    }

    // Also verify reviewer hold and release window through the same beforePush path.
    const [revT] = await db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "Reviewer held", number: seq++, assigneeAgentId: dev!.id, systemState: "review", diffFiles: ["src/a.ts"] })
      .returning();
    await db.insert(activity).values({ companyId: co!.id, ticketId: revT!.id, kind: "merge_line", summary: "Merge line: approved", detail: { event: "approved", by: "Reviewer" } });
    await createHold(db, { ticketId: revT!.id, reviewRequestId: null, reviewerAgentId: rev!.id, reason: "Hold for sequence", releaseAt: null, waits: [{ ticketId: blocker!.id }] });
    expect(await rctx.refuseIfHeld(revT!.id, { beforePush: true }).catch((e) => e)).toBeInstanceOf(ReviewHeldError);

    expect((await mergeHolds(db, wfId)).some((h) => h.kind === "release_window")).toBe(true);
    expect((await mergeHolds(db, docsId)).some((h) => h.kind === "release_window")).toBe(true);

    expect(takeovers).toBe(3);
    expect(heldTickets.length).toBe(8);

    // Clear every hold and confirm refuseIfHeld beforePush now allows each ticket to push.
    for (const h of heldTickets) {
      await h.clear();
      await expect(rctx.refuseIfHeld(h.id, { beforePush: true })).resolves.toBeUndefined();
    }

    // A Release run succeeds (window closes): the half-made holds lift and both tickets may push again.
    const closedState: ReleaseWindowState = { ...wState, open: null };
    await db.insert(settings).values({ key: releaseWindowKey(p!.id), value: closedState }).onConflictDoUpdate({ target: settings.key, set: { value: closedState } });
    for (const id of [wfId, docsId]) {
      await db.update(reviewHolds).set({ status: "released", closedAt: new Date(), closedBy: "Boss Man" }).where(and(eq(reviewHolds.ticketId, id), eq(reviewHolds.status, "open")));
      await expect(rctx.refuseIfHeld(id, { beforePush: true })).resolves.toBeUndefined();
    }
  });
});

// Anonymised 24h live merge_line hold/takeover window (21-22 Dec 2026) exported via merge_line_records for BOS-4565.
// Ticket IDs are replaced with letters (A..E); agent names, titles and commit SHAs are omitted.
const DEC22_HOLD_EVENTS = [
  // test-clock-ok: recorded replay timestamps, never compared with the real clock
  { at: "2026-12-21T20:51:32.859Z", event: "takeover" as const }, // test-clock-ok: replay timestamp
  { who: "A", at: "2026-12-22T06:06:09.068Z", event: "hold_started" as const, hold: "sign_off" as const }, // test-clock-ok: replay timestamp
  { who: "B", at: "2026-12-22T07:13:33.536Z", event: "hold_started" as const, hold: "quick_check" as const }, // test-clock-ok: replay timestamp
  { at: "2026-12-22T10:21:23.729Z", event: "takeover" as const }, // test-clock-ok: replay timestamp
  { who: "C", at: "2026-12-22T11:24:34.956Z", event: "hold_started" as const, hold: "sign_off" as const }, // test-clock-ok: replay timestamp
  { who: "C", at: "2026-12-22T12:21:28.789Z", event: "hold_started" as const, hold: "waits_on" as const }, // test-clock-ok: replay timestamp
  { who: "D", at: "2026-12-22T14:01:20.192Z", event: "hold_started" as const, hold: "quick_check" as const }, // test-clock-ok: replay timestamp
  { who: "E", at: "2026-12-22T14:20:10.943Z", event: "hold_started" as const, hold: "quick_check" as const }, // test-clock-ok: replay timestamp
  { at: "2026-12-22T16:02:31.505Z", event: "takeover" as const }, // test-clock-ok: replay timestamp
];

describe("BOS-4565 / BOS-3955: recent merge-line replay and own-check exception across server restarts", () => {
  it("replays the 21-22 Dec 2026 holds and takeovers, and keeps the own-check exception across restarts while a normal wait is open", async () => {
    const { db } = await shared;
    await db.delete(checkJobs);
    await db.delete(settings);
    const [co] = await db.insert(companies).values({ name: "BOS-4565 Replay Co" }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Main" }).returning();
    const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();

    const makeCtx = () => reviewContext(db, {} as ReviewDeps);
    let rctx = makeCtx();

    const [blocker] = await db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: p!.id, title: "Normal prerequisite", number: 950, assigneeAgentId: dev!.id, systemState: "in_progress" })
      .returning();

    let seq = 1;
    const heldTickets: Array<{ id: string; kind: string; ownCheckId?: string; clear: () => Promise<void> }> = [];
    let takeovers = 0;

    for (const ev of DEC22_HOLD_EVENTS) {
      if (ev.event === "takeover") {
        // Simulate server restart/takeover: reset in-memory trains and build a fresh context on the same DB.
        resetTrains();
        rctx = makeCtx();
        takeovers++;
        for (const h of heldTickets) {
          const holds = await mergeHolds(db, h.id);
          expect(holds.length).toBeGreaterThan(0);
          if (h.ownCheckId) {
            // Own-check exception holds after restart: only the normal wait is reported, never the own check.
            expect(await mergeWaits(db, { id: h.id, projectId: p!.id, fixesMergeCheck: false })).toEqual([blocker!.id]);
            expect(holds.filter((x) => x.kind === "waits")).toEqual([{ kind: "waits", ids: [blocker!.id] }]);
            expect(await rctx.refuseIfHeld(h.id, { beforePush: true }).catch((e) => e)).toBeInstanceOf(ReviewHeldError);
          }
        }
        continue;
      }

      const [t] = await db
        .insert(tickets)
        .values({ companyId: co!.id, projectId: p!.id, title: `Recent ${ev.who}-${seq}`, number: seq++, assigneeAgentId: dev!.id, systemState: "review", diffFiles: ["src/a.ts"] })
        .returning();
      await db.insert(activity).values({ companyId: co!.id, ticketId: t!.id, kind: "merge_line", summary: "Merge line: approved", detail: { event: "approved", by: "Reviewer" } });

      let clear: () => Promise<void>;
      let ownCheckId: string | undefined;
      if (ev.hold === "sign_off") {
        const [card] = await db
          .insert(decisions)
          .values({ companyId: co!.id, kind: "question", raisedByAgentId: null, question: "Merge it?", options: ["Approve and merge", "Send it back"], recommendedOption: "Approve and merge", context: { type: "risk_review", ticketId: t!.id, head: "a".repeat(40) } })
          .returning();
        clear = async () => {
          await db.update(decisions).set({ status: "answered", answer: "Approve and merge" }).where(eq(decisions.id, card!.id));
        };
      } else if (ev.hold === "quick_check") {
        const [job] = await db
          .insert(checkJobs)
          .values({ companyId: co!.id, projectId: p!.id, ticketId: t!.id, kind: "pre_review", scope: "quick", commit: "d".repeat(40), tree: `tree-dec22-${seq}`, state: "running", requestedBy: dev!.id })
          .returning();
        clear = async () => {
          await db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.id, job!.id));
          await db.update(reviewHolds).set({ status: "released", closedAt: new Date(), closedBy: "Boss Man" }).where(and(eq(reviewHolds.ticketId, t!.id), eq(reviewHolds.status, "open")));
        };
      } else {
        // Attach BOTH a normal wait and a legacy own-check wait (checksTicketId = t.id) to prove the own-check is ignored
        // before and after server restarts while the normal wait still holds.
        const [ownCheck] = await db
          .insert(tickets)
          .values({ companyId: co!.id, projectId: p!.id, title: `Own check for ${ev.who}`, number: seq++, assigneeAgentId: dev!.id, systemState: "backlog", noCode: true, checksTicketId: t!.id, checksCriterion: 2 })
          .returning();
        ownCheckId = ownCheck!.id;
        await db.insert(ticketDependencies).values([
          { blockedTicketId: t!.id, blockerTicketId: blocker!.id, until: "merged" },
          { blockedTicketId: t!.id, blockerTicketId: ownCheck!.id, until: "done" },
        ]);
        expect(await mergeWaits(db, { id: t!.id, projectId: p!.id, fixesMergeCheck: false })).toEqual([blocker!.id]);
        clear = async () => {
          // Clear ONLY the normal blocker; leave the own-check open and linked to prove it does not hold the merge.
          await db.delete(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, t!.id), eq(ticketDependencies.blockerTicketId, blocker!.id)));
          await db.update(reviewHolds).set({ status: "released", closedAt: new Date(), closedBy: "Boss Man" }).where(and(eq(reviewHolds.ticketId, t!.id), eq(reviewHolds.status, "open")));
        };
      }

      const err = await rctx.refuseIfHeld(t!.id, { beforePush: true }).catch((e) => e);
      if (ev.hold === "sign_off") {
        expect(isSignoffPending(err)).toBe(true);
      } else {
        expect(err).toBeInstanceOf(ReviewHeldError);
      }
      heldTickets.push({ id: t!.id, kind: ev.hold, ownCheckId, clear });
    }

    expect(takeovers).toBe(3);
    expect(heldTickets.length).toBe(6);

    // Clear every real hold (leaving the own-check open and linked) and confirm refuseIfHeld beforePush allows each ticket to push.
    for (const h of heldTickets) {
      await h.clear();
      if (h.ownCheckId) {
        expect(await mergeWaits(db, { id: h.id, projectId: p!.id, fixesMergeCheck: false })).toEqual([]);
        expect(await mergeHolds(db, h.id)).toEqual([]);
      }
      await expect(rctx.refuseIfHeld(h.id, { beforePush: true })).resolves.toBeUndefined();
    }
  });
});

// BOS-4737 / BOS-3955 review rule: the 24h 24-25 Dec merge_line_records and check_jobs export (fixtures/merge-line-24-25-dec.ts,
// from a stretch with 5 or more jobs waiting) replayed with the release window driven through releaseWindowService/stepWindow,
// including a skipped green Release run. Asserts workflow and docs-record changes stay held, no merge check waits behind a
// later-queued pre-review check, and every queued job starts.
describe("24-25 Dec 24h replay with the release window driven by the service (BOS-4737, BOS-3955)", () => {
  it("replays the fixture's release_window open/close rows with a skipped green run between them: workflow and docs-record changes stay held, then release on a real release", async () => {
    const { db } = await shared;
    await db.delete(checkJobs);
    await db.delete(settings);
    const [co] = await db.insert(companies).values({ name: "BOS-4737 24-25 Dec Replay Co" }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Main", repoUrl: "https://github.com/example/app.git", gitHost: "github", gitApiBase: "https://api.github.com", defaultBranch: "main" }).returning();
    const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();

    const openRow = DEC25_LINE.find((r) => r.event === "hold_started" && r.hold === "release_window");
    const closeRow = openRow && DEC25_LINE.find((r) => r.who === openRow.who && r.at > openRow.at && r.event === "hold_ended" && r.hold === "release_window");
    if (!openRow || !closeRow) throw new Error("24-25 Dec fixture has no release_window open/close pair");
    const openMs = Date.parse(openRow.at);
    const closeMs = Date.parse(closeRow.at);
    const SHA_A = "a".repeat(40);
    const SHA_B = "b".repeat(40);
    const changelog = (sha: string) => `# What's new\n\n<!-- Docs checked up to ${sha} -->\n\n## 24 December 2026\n\n- A line.\n`;
    const releaseRun = (id: number, created: string, updated: string): WorkflowRun => ({
      id,
      attempt: 1,
      name: "Release",
      event: "schedule",
      status: "completed",
      conclusion: "success",
      headSha: SHA_B,
      headMessage: "",
      path: ".github/workflows/release.yml",
      url: `https://github.example.com/runs/${id}`,
      createdAt: created,
      updatedAt: updated,
    });
    const skippedJobs: WorkflowJob[] = [
      { id: 1, name: "resolve", status: "completed", conclusion: "success", url: "", steps: [] },
      { id: 2, name: "release", status: "completed", conclusion: "skipped", url: "", steps: [] },
    ];
    const ranJobs: WorkflowJob[] = [
      { id: 1, name: "resolve", status: "completed", conclusion: "success", url: "", steps: [] },
      { id: 2, name: "release", status: "completed", conclusion: "success", url: "", steps: [] },
    ];

    let text = changelog(SHA_A);
    let runs: WorkflowRun[] = [];
    const jobs = new Map<number, WorkflowJob[]>();
    const gitHosts = {
      fileText: async () => text,
      runsOfWorkflow: async () => runs,
      runJobs: async (_cfg: unknown, _token: unknown, runId: number) => jobs.get(runId) ?? [],
    };
    let clock = new Date(openMs - 60 * 60_000);
    const makeService = () => releaseWindowService(db, { gitHosts, gitToken: async () => "token-for-test", now: () => clock });
    const svc = makeService();

    // Baseline, then the docs record changes at the fixture's release_window hold_started row: the service opens the window.
    await svc.run(p!.id);
    text = changelog(SHA_B);
    clock = new Date(openMs);
    expect(await svc.run(p!.id)).toMatchObject({ opened: 1 });
    expect((await readWindowState(db, p!.id))?.open).toMatchObject({ record: SHA_B });

    const [wf] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Workflow change", number: 1, assigneeAgentId: dev!.id, systemState: "review", diffFiles: [".github/workflows/ci.yml"] }).returning();
    const [docs] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Docs-record change", number: 2, assigneeAgentId: dev!.id, systemState: "review", diffFiles: ["CHANGELOG.md"] }).returning();
    await recordDocsRecordChange(db, docs!.id, true);
    for (const id of [wf!.id, docs!.id]) {
      expect((await releaseWindowHold(db, id, clock))?.because).toBe(id === wf!.id ? "workflows" : "docs_record");
    }

    // A scheduled Release run ends green with its release job skipped, before the fixture's hold_ended row.
    const skippedAt = new Date(Math.min(closeMs - 10 * 60_000, openMs + 10 * 60_000));
    runs = [releaseRun(701, new Date(openMs + 60_000).toISOString(), skippedAt.toISOString())];
    jobs.set(701, skippedJobs);
    clock = new Date(skippedAt.getTime() + 60_000);
    expect(await svc.run(p!.id)).toMatchObject({ closed: 0 });
    expect((await readWindowState(db, p!.id))?.open).toMatchObject({ record: SHA_B });
    expect((await readWindowState(db, p!.id))?.open?.halfMade).toBeUndefined();
    for (const id of [wf!.id, docs!.id]) {
      expect((await releaseWindowHold(db, id, clock))?.because).toBe(id === wf!.id ? "workflows" : "docs_record");
    }

    // Restart the service: the ordinary window and both holds are still in the database from the service-driven state.
    const svcAfterRestart = makeService();
    expect(await svcAfterRestart.run(p!.id)).toMatchObject({ closed: 0 });
    expect((await readWindowState(db, p!.id))?.open).toMatchObject({ record: SHA_B });
    for (const id of [wf!.id, docs!.id]) {
      expect((await releaseWindowHold(db, id, clock))?.because).toBe(id === wf!.id ? "workflows" : "docs_record");
    }

    // A later Release run really releases at the fixture's hold_ended row: the window closes and both holds lift.
    runs = [...runs, releaseRun(702, new Date(closeMs - 5 * 60_000).toISOString(), new Date(closeMs - 60_000).toISOString())];
    jobs.set(702, ranJobs);
    clock = new Date(closeMs + 1000);
    expect(await svcAfterRestart.run(p!.id)).toMatchObject({ closed: 1 });
    expect((await readWindowState(db, p!.id))?.open).toBeNull();
    for (const id of [wf!.id, docs!.id]) {
      expect(await releaseWindowHold(db, id, clock)).toBeNull();
    }
  });

  for (const slots of [1, 3, 5]) {
    it(`replays the ${DEC25_CHECK_JOBS.length} 24-25 Dec check jobs with ${slots} slot(s): max 5+ waiting, every job starts and no merge check waits behind a later-queued pre-review check`, async () => {
      const r = await replayQueue(slots, DEC25_CHECK_JOBS);
      expect(r.total).toBe(DEC25_CHECK_JOBS.length);
      expect(r.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(r.started).toBe(r.total);
      expect(r.violations).toBe(0);
    }, 120_000);
  }
});
