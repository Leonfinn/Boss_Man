// BOS-4325 / BOS-3955: 24-hour anonymised live replay (15-16 Dec 2026, fixtures/merge-line-15-16-dec.ts).
// Covers the live 16 Dec 14:25-17:32 UTC incident where pre-15:30 merge attempts kept pushing bossman-ci branches and
// waiting on GitHub CI after "Wait for GitHub CI before merging" was unticked at ~15:30 UTC, plus the 18:21 UTC takeover.
//
// Asserts:
//   1. Check-queue replay across 1, 3 and 5 slots: peak waiting >= 5, every queued job starts, and no merge check ever
//      waits behind a pre-review check that queued after it.
//   2. Live merge-line replay through the real changed ciStep / ciNow / publishAndWait / waitForCi code (PGlite):
//      - Pre-15:30 attempts push bossman-ci and enter GitHub CI wait normally while wait_for_ci is true.
//      - Unticking wait_for_ci at 15:30 UTC stops every in-flight pre-15:30 CI wait cleanly with zero GitHub cancel/unpublish calls.
//      - All 17 post-15:30 slot/restack CI triggers from pre-15:30 attempts (and all post-15:30 and post-18:21-takeover attempts)
//        see ciNow() === null and produce zero bossman-ci pushes, zero GitHub API calls, zero cancels and zero unpublishes.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { ciStep } from "../src/services/merge-ci-step.js";
import type { MergeAttempt } from "../src/services/merge-attempt.js";
import type { CiStop } from "../src/services/ci-publish.js";
import { gatesMerges } from "@boss-man/shared";
import { resetTrains } from "../src/services/merge-train.js";
import { reviewContext, type ReviewDeps } from "../src/services/review-ctx.js";
import type { ReviewSelf } from "../src/services/review.js";
import { DEC16_CHECK_JOBS, DEC16_LINE, DEC16_WINDOW } from "./fixtures/merge-line-15-16-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

async function replayCheckQueue(slots: number) {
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

describe("24-hour live replay: unticking Wait for GitHub CI (15-16 Dec, BOS-4325 / BOS-3955)", () => {
  it("fixture covers a full 24h busy window and captures the 17 post-15:30 stale-CI triggers", () => {
    const spanMs = Date.parse(DEC16_WINDOW.to) - Date.parse(DEC16_WINDOW.from);
    expect(spanMs).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
    expect(DEC16_LINE.length).toBeGreaterThan(500);
    expect(DEC16_CHECK_JOBS.length).toBeGreaterThan(100);

    // Peak simultaneous tickets waiting for a merge slot >= 5.
    const inTrainHold = new Set<string>();
    let peakTrainWait = 0;
    const lastAttempt = new Map<string, string>();
    const postUntickCiFromOldAttempt: string[] = [];
    for (const row of DEC16_LINE) {
      if (row.event === "attempt") lastAttempt.set(row.who, row.at);
      if (row.event === "hold_started" && row.hold === "train") inTrainHold.add(row.who);
      if ((row.event === "hold_ended" && row.hold === "train") || row.event === "merged" || row.event === "left") inTrainHold.delete(row.who);
      if (inTrainHold.size > peakTrainWait) peakTrainWait = inTrainHold.size;
      if (row.event === "ci_wait_started" && row.at >= DEC16_WINDOW.untickAt) {
        const started = lastAttempt.get(row.who);
        if (started && started < DEC16_WINDOW.untickAt) postUntickCiFromOldAttempt.push(row.who);
      }
    }
    expect(peakTrainWait).toBeGreaterThanOrEqual(5);
    expect(postUntickCiFromOldAttempt).toHaveLength(17);
    expect(new Set(postUntickCiFromOldAttempt).size).toBe(8);
    expect(DEC16_LINE.some((r) => r.event === "takeover")).toBe(true);
  });

  for (const slots of [1, 3, 5]) {
    it(`check queue replay (${slots} slot${slots > 1 ? "s" : ""}): every queued job starts and no merge check waits behind a later pre-review check`, async () => {
      const res = await replayCheckQueue(slots);
      expect(res.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(res.started).toBe(res.total);
      expect(res.violations).toBe(0);
    }, 30_000);
  }

  it("replays all 581 live merge-line rows through ciStep/ciNow/publishAndWait: zero bossman-ci pushes or GitHub writes after 15:30 untick (including across 18:21 takeover)", async () => {
    const { db } = await shared;
    await db.delete(settings);
    const [co] = await db.insert(companies).values({ name: "CI Replay Co" }).returning();
    const [proj] = await db
      .insert(projects)
      .values({ companyId: co!.id, name: "Main", repoUrl: "https://github.com/example/app.git", verifyCommand: "pnpm test", githubCi: "every_merge" })
      .returning();
    const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();

    const uniqueLetters = [...new Set(DEC16_LINE.map((r) => r.who).filter((w) => w !== "SYS"))];
    const ticketByLetter = new Map<string, typeof tickets.$inferSelect>();
    let num = 1;
    for (const who of uniqueLetters) {
      const [t] = await db
        .insert(tickets)
        .values({ companyId: co!.id, projectId: proj!.id, title: `Ticket ${who}`, number: num++, assigneeAgentId: dev!.id, systemState: "review", branch: `bossman/t-${who}` })
        .returning();
      ticketByLetter.set(who, t!);
    }

    let phase: "before" | "stopping" | "after" = "before";
    let onPublish: (() => void) | null = null;
    const stats = {
      publishesBefore: 0,
      publishesAfter: 0,
      unpublishesBefore: 0,
      unpublishesAfter: 0,
      cancelsBefore: 0,
      cancelsAfter: 0,
      ghReadsBefore: 0,
      ghReadsAfter: 0,
      stoppedOnUntick: 0,
      preUntickCiEventsChecked: 0,
      postUntickRestackOrSeatChecks: 0,
      takeovers: 0,
    };

    const gitHosts = {
      ciStatus: async (_cfg: unknown, _token: string, sha: string) => {
        if (phase === "after") stats.ghReadsAfter++;
        else stats.ghReadsBefore++;
        // Target head probe passes; published merge commits stay running until stopped.
        if (sha === "0".repeat(40)) return { state: "passed" as const, total: 1, waiting: [], failed: [] };
        return { state: "running" as const, total: 1, waiting: ["CI"], failed: [] };
      },
      cancelRuns: async () => {
        if (phase !== "before") stats.cancelsAfter++;
        else stats.cancelsBefore++;
        return { cancelled: 1, still: 0 };
      },
      workflowRuns: async () => [],
      rerunFailedJobs: async () => ({ ok: true }),
      rerunRun: async () => ({ ok: true }),
    } as unknown as NonNullable<ReviewDeps["gitHosts"]>;

    const makeCtx = () =>
      reviewContext(db, {
        runners: {
          can: () => true,
          forCompany: () => ({ id: "r1" }),
        },
        wake: () => undefined,
        notify: () => undefined,
        gitToken: async () => "fake-git-token",
        gitCiToken: async () => "fake-ci-token",
        gitHosts,
        ciTiming: { pollMs: 10, graceMs: 2_000, ceilingMs: 20_000, retryMs: 5, afterGatePassMs: 5_000 },
      } as unknown as ReviewDeps);

    let rctx = makeCtx();
    const fakeSelf = { startLanding: () => undefined, releaseHolds: async () => 0 } as unknown as ReviewSelf;
    // BOS-4370: the company switch is folded into the project's GitHub CI setting. "Ticked" is "Every merge"; "unticked" is what
    // the migration maps an unticked switch to, "Only before review of CI and image changes" (review_only).
    const setMode = async (mode: "every_merge" | "review_only") => {
      await db.update(projects).set({ githubCi: mode }).where(eq(projects.id, proj!.id));
    };
    const wanted = async () => {
      const [row] = await db.select({ value: projects.githubCi }).from(projects).where(eq(projects.id, proj!.id));
      return gatesMerges(row?.value);
    };
    // Start the day on "Every merge" (as on 16 Dec before 15:30 UTC, with the switch ticked).
    await setMode("every_merge");
    let commitSeq = 1;
    const nextSha = () => (commitSeq++).toString(16).padStart(40, "0");

    type ActiveAttempt = {
      who: string;
      startedAt: string;
      step: Awaited<ReturnType<typeof ciStep>>;
      inFlight: { stop: CiStop; done: Promise<{ kind: string }> } | null;
    };

    const active = new Map<string, ActiveAttempt>();

    const startAttempt = async (who: string, at: string) => {
      const t = ticketByLetter.get(who)!;
      const attempt = {
        t,
        ticketId: t.id,
        opts: undefined,
        runner: { id: "r1" },
        repoUrl: "https://github.com/example/app.git",
        defaultBranch: "main",
        verifyCommand: "pnpm test",
        landing: "merge" as const,
        gitHost: "github" as const,
        gitApiBase: "https://api.github.com",
        githubCi: "every_merge",
        touch: async () => undefined,
        inReview: async () => true,
        leftReview: async () => false,
        ask: async (build: (id: string) => unknown) => {
          const cmd = build("req") as { phase?: string; commit?: string };
          if (cmd.phase === "publish") {
            if (phase !== "before") stats.publishesAfter++;
            else stats.publishesBefore++;
            const wake = onPublish;
            onPublish = null;
            wake?.();
            return { status: "published", branch: `bossman-ci/${t.id}`, commit: cmd.commit, hasWorkflows: true };
          }
          if (cmd.phase === "unpublish") {
            if (phase !== "before") stats.unpublishesAfter++;
            else stats.unpublishesBefore++;
            return { status: "unpublished", branch: `bossman-ci/${t.id}` };
          }
          return { status: "merged", commit: nextSha() };
        },
        sendBack: async () => null,
        keepBounce: async () => undefined,
        whileActive: async <T>(fn: () => Promise<T>) => fn(),
        readDiff: async () => null,
        changed: null,
        askMerge: async () => ({ status: "merged", commit: nextSha() }),
        checks: ["pnpm test"],
        combinedCommand: "pnpm test",
        named: (c: string) => c,
        kindOf: () => "verify" as const,
        timedCheck: async <T>(_c: string, _w: unknown, _s: unknown, _v: unknown, fn: () => Promise<T>) => fn(),
        checkFailed: async () => ({ outcome: "verify_failed" as const, delivered: null, detail: null }),
        checkPrio: 1,
        serverChecks: true,
        ci: null,
        flakyCheck: null,
      } as unknown as MergeAttempt;

      const step = await ciStep.call(fakeSelf, rctx, attempt);
      active.set(who, { who, startedAt: at, step, inFlight: null });
      return active.get(who)!;
    };

    const stopInFlight = async (a: ActiveAttempt, disabled: boolean) => {
      if (!a.inFlight) return;
      const { stop, done } = a.inFlight;
      a.inFlight = null;
      if (disabled) stop.disabled = true;
      stop.stopped = true;
      const res = await done;
      expect(res.kind).toBe("stopped");
      if (disabled) {
        expect(stop.disabled).toBe(true);
        stats.stoppedOnUntick++;
      }
    };

    for (const row of DEC16_LINE) {
      // Cross the 15:30 UTC owner untick: change the project's GitHub CI setting (BOS-4370) and wake all in-flight CI waits.
      if (phase === "before" && row.at >= DEC16_WINDOW.untickAt) {
        phase = "stopping";
        await setMode("review_only");
        expect(await wanted()).toBe(false);
        for (const a of active.values()) {
          if (a.inFlight) {
            // Mirrors merge-rounds.ts trainCi watch poll: re-read the project's setting live (ciWantedNow) and set disabled + stopped.
            if (!(await wanted())) {
              await stopInFlight(a, true);
            }
          }
        }
        phase = "after";
      }

      if (row.event === "takeover") {
        // Simulate 18:21 UTC server restart: stop any open loops, clear in-memory attempts, rebuild ReviewCtx on same DB.
        for (const a of active.values()) await stopInFlight(a, phase !== "before");
        active.clear();
        rctx = makeCtx();
        stats.takeovers++;
        expect(await wanted()).toBe(false);
        continue;
      }

      if (row.event === "attempt") {
        const existing = active.get(row.who);
        if (existing) await stopInFlight(existing, phase !== "before");
        await startAttempt(row.who, row.at);
        continue;
      }

      if (row.event === "ci_wait_started") {
        const a = active.get(row.who) ?? (await startAttempt(row.who, row.at));
        const sha = nextSha();
        const prep = { commit: sha, tree: `tree-${sha.slice(0, 8)}`, targetSha: "0".repeat(40) };
        if (phase === "before") {
          expect(await a.step.ciNow()).not.toBeNull();
          const stop: CiStop = { stopped: false };
          const published = new Promise<void>((res) => {
            onPublish = res;
          });
          const done = a.step.publishAndWait(prep, stop);
          a.inFlight = { stop, done };
          // Wait until this pre-15:30 wait actually pushed and entered the wait loop.
          await published;
        } else {
          // Post-15:30: even on pre-15:30 attempts, ciNow() returns null and publishAndWait short-circuits with zero GitHub calls.
          if (a.startedAt < DEC16_WINDOW.untickAt) stats.preUntickCiEventsChecked++;
          expect(await a.step.ciNow()).toBeNull();
          const stop: CiStop = { stopped: false };
          const res = await a.step.publishAndWait(prep, stop);
          expect(res.kind).toBe("stopped");
          expect(stop.disabled).toBe(true);
        }
        continue;
      }

      if (row.event === "ci_wait_ended") {
        const a = active.get(row.who);
        if (a?.inFlight) await stopInFlight(a, phase !== "before");
        continue;
      }

      if (phase === "after" && (row.event === "restacked" || (row.event === "hold_ended" && row.hold === "train"))) {
        const a = active.get(row.who);
        if (a) {
          stats.postUntickRestackOrSeatChecks++;
          expect(await a.step.ciNow()).toBeNull();
        }
        continue;
      }

      if (row.event === "merged" || row.event === "left") {
        const a = active.get(row.who);
        if (a) {
          await stopInFlight(a, phase !== "before");
          if (row.event === "merged") active.delete(row.who);
        }
      }
    }

    for (const a of active.values()) await stopInFlight(a, phase !== "before");

    // Pre-15:30: GitHub CI ran normally while ticked on.
    expect(stats.publishesBefore).toBeGreaterThan(0);
    // At 15:30 untick: in-flight pre-15:30 waits stopped cleanly with disabled=true.
    expect(stats.stoppedOnUntick).toBeGreaterThan(0);
    // All 17 post-15:30 stale-attempt triggers and post-untick restacks/slot entries were replayed through ciStep.
    expect(stats.preUntickCiEventsChecked).toBe(17);
    expect(stats.postUntickRestackOrSeatChecks).toBeGreaterThan(0);
    expect(stats.takeovers).toBe(1);
    // BOS-4325 core rule: ZERO bossman-ci pushes, ZERO GitHub reads, ZERO cancels and ZERO unpublishes after untick.
    expect(stats.publishesAfter).toBe(0);
    expect(stats.unpublishesAfter).toBe(0);
    expect(stats.cancelsAfter).toBe(0);
    expect(stats.ghReadsAfter).toBe(0);

    // Re-ticking the setting takes effect live without a restart.
    await setMode("every_merge");
    const reEnabled = await startAttempt("C", DEC16_WINDOW.to);
    expect(await reEnabled.step.ciNow()).not.toBeNull();
  }, 60_000);
});
