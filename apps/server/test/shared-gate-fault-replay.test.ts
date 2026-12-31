// BOS-4262 under the BOS-3955 replay rule: 24 hours of anonymised live merge-queue and check-queue rows
// (26-27 Dec 2026, fixtures/bos-4262-merge-line-26-27-dec.json; ticket ids replaced by T1..T116, zero agent/host
// names, commit hashes, titles, files or notes; peak 23 waiting on the merge line and peak 16 waiting in the check queue).
//
// Proves at 1, 3 and 5 slots:
//  1. With no gate fault standing, behaviour is unchanged: every queued job starts, no merge check waits behind a
//     later-queued pre-review check, and arrivals from the 24h window land cleanly in order with zero fault cards.
//  2. Under a refused push partway through the live arrivals (BOS-4262), the merge queue stops after the first refusal
//     under one shared-gate-fault owner card (zero merge-stuck cards), holds the remaining approved tickets in review,
//     resumes automatically in queue order once pushes succeed again, starts every queued job, and never lets a merge
//     check wait behind a later-queued pre-review check.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";

vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "15";
  process.env.BOSSMAN_MERGE_RETARGET_MS = "15";
  process.env.BOSSMAN_TRAIN_TRIAL_MIN_MS = "15";
});

import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, decisions, settings, tickets } from "../src/db/schema.js";
import { checkQueue } from "../src/services/check-queue.js";
import { GATE_FAULT_PROBE_MS } from "../src/services/gate-fault-hold.js";
import { MERGE_LINE_KIND } from "../src/services/merge-line.js";
import { resetTrains } from "../src/services/merge-train.js";
import { holdView } from "../src/services/review-holds.js";
import { replayCheckQueue, type ReplayJob } from "./helpers/check-queue-replay.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sharedDatabase } from "./helpers/shared-server.js";

type Fixture = {
  window: { from: string; to: string };
  mergeLine: Array<{ at: string; event: string; t: string; hold?: string; passed?: boolean }>;
  checkJobs: Array<{ t: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; queued: string; started: string | null; finished: string | null }>;
};

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/bos-4262-merge-line-26-27-dec.json", import.meta.url), "utf8")) as Fixture;

const REFUSED =
  "Couldn't push the merge to main: remote: Permission to example/repo.git denied to bossman-bot.\nfatal: unable to access 'https://github.com/example/repo.git/': The requested URL returned error: 403";

const HEAD = "b".repeat(40);

const checkDb = openPglite();
afterAll(async () => (await checkDb).close());

describe("26-27 Dec 24h anonymised live fixture integrity (BOS-4262 / BOS-3955)", () => {
  it("spans ~24h with peak waiting >= 5 on both merge_line and check_jobs and contains only anonymised ids", () => {
    const spanMs = Date.parse(FIXTURE.window.to) - Date.parse(FIXTURE.window.from);
    expect(spanMs).toBeGreaterThan(23 * 3_600_000);
    expect(FIXTURE.mergeLine.length).toBeGreaterThan(1000);
    expect(FIXTURE.checkJobs.length).toBeGreaterThan(200);

    // Every ticket id is anonymised (empty for takeover rows, or T<n>); no UUIDs, names, or URLs.
    for (const row of FIXTURE.mergeLine) expect(row.t).toMatch(/^(?:|T\d+)$/);
    for (const row of FIXTURE.checkJobs) expect(row.t).toMatch(/^T\d+$/);

    // Peak waiting depth on the merge line >= 5.
    const inTrain = new Set<string>();
    let peakTrain = 0;
    for (const row of FIXTURE.mergeLine) {
      if (row.event === "hold_started" && row.hold === "train") inTrain.add(row.t);
      if ((row.event === "hold_ended" && row.hold === "train") || row.event === "merged" || row.event === "left") inTrain.delete(row.t);
      if (inTrain.size > peakTrain) peakTrain = inTrain.size;
    }
    expect(peakTrain).toBeGreaterThanOrEqual(5);

    // Peak waiting depth on check_jobs >= 5.
    const edges: Array<[number, number]> = [];
    for (const j of FIXTURE.checkJobs) {
      if (!j.started || !j.finished) continue;
      edges.push([Date.parse(j.queued), 1], [Date.parse(j.started), -1]);
    }
    edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0;
    let peakCheck = 0;
    for (const [, d] of edges) {
      cur += d;
      if (cur > peakCheck) peakCheck = cur;
    }
    expect(peakCheck).toBeGreaterThanOrEqual(5);
  });
});

describe("26-27 Dec 24h check-queue replay with no gate fault standing (BOS-4262 / BOS-3955)", () => {
  // Shift fixture timestamps relative to now so no literal dates reach the clock.
  const firstMs = Date.parse(FIXTURE.window.from);
  const shiftMs = Date.now() - 25 * 3_600_000 - firstMs;
  const shift = (iso: string | null) => (iso ? new Date(Date.parse(iso) + shiftMs).toISOString() : null);
  const jobs: ReplayJob[] = FIXTURE.checkJobs.map((j) => ({
    who: j.t,
    kind: j.kind,
    scope: j.scope,
    queued: shift(j.queued)!,
    started: shift(j.started),
    finished: shift(j.finished),
  }));

  for (const slots of [1, 3, 5]) {
    it(`${slots} slot${slots > 1 ? "s" : ""}: every queued job starts, peak waiting >= 5, and no merge check waits behind a later-queued pre-review check`, async () => {
      const res = await replayCheckQueue((await checkDb).db, jobs, slots);
      expect(res.total).toBe(jobs.length);
      expect(res.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(res.unstarted).toBe(0);
      expect(res.violations).toEqual([]);
    }, 60_000);
  }
});

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
beforeAll(async () => {
  shared = await sharedDatabase();
}, 30_000);
afterAll(async () => {
  await shared?.close();
});

let current: Awaited<ReturnType<typeof buildApp>> | undefined;
const loops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(loops.splice(0).map((stop) => stop()));
  await current?.app.close();
  current = undefined;
  resetTrains();
});

async function setupReplay(slots: number) {
  resetTrains();
  await shared.reset();
  const db = shared.db;
  const b = (current = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
  }));
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    b.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "Replay Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Main" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/main.git", verifyCommand: "pnpm test" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Worker" })).json() as { id: string };
  await db.insert(settings).values({ key: "check_queue_mode", value: "server" });
  await db.insert(settings).values({ key: "check_slots", value: slots });
  await db.insert(settings).values({ key: "merge_train_unproven_cap", value: 20 });
  await db.insert(settings).values({ key: "merge_train", value: true });

  const names = new Map<string, string>();
  const hex = (n: number) => n.toString(16).padStart(40, "0");
  let seq = 1;
  let mainSha = hex(seq);
  const commits = new Map<string, { has: string[] }>([[mainSha, { has: [] }]]);
  const git = {
    refuse: null as string | null,
    refuseFrom: 0,
    pushes: [] as string[],
    refused: [] as string[],
    seen: [] as string[],
  };

  b.runners.connect(
    reg.runnerId,
    (c: RunnerCommand) => {
      const requestId = (c as { requestId: string }).requestId;
      const reply = (r: { ok: boolean; data?: unknown; error?: string }) => queueMicrotask(() => b.runners.resolveReply({ requestId, ...r }));
      if (c.type === "workspace.diff") {
        const diff: WorkspaceDiff = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "src/x.ts", added: 1, removed: 0 }], diff: "+x", truncated: false };
        reply({ ok: true, data: diff });
      }
      if (c.type === "workspace.carried") reply({ ok: true, data: { carried: [] } });
      if (c.type === "workspace.migrations") reply({ ok: true, data: { needed: false, reason: "none" } });
      if (c.type === "workspace.covers") reply({ ok: true, data: { covers: false, reason: "new", newCommits: 0, handMerges: 0 } });
      if (c.type === "workspace.merge") {
        const m = c as unknown as { ticketId: string; phase?: string; base?: string; commit?: string; tree?: string; expectBase?: string };
        const who = names.get(m.ticketId) ?? m.ticketId;
        git.seen.push(who);
        if (m.phase === "prepare") {
          const base = m.base ?? mainSha;
          const has = [...new Set([...(commits.get(base)?.has ?? []), who])];
          const commit = hex(++seq);
          commits.set(commit, { has });
          reply({ ok: true, data: { status: "prepared", commit, tree: `tree:${[...has].sort().join(",")}`, targetSha: base, branchSha: HEAD } });
        } else {
          if (git.refuse && git.pushes.length >= git.refuseFrom) {
            git.refused.push(who);
            reply({ ok: false, error: git.refuse });
            return true;
          }
          if (m.expectBase && m.expectBase !== mainSha) {
            reply({ ok: true, data: { status: "main_moved" } });
            return true;
          }
          const has = [...new Set([...(commits.get(mainSha)?.has ?? []), who])];
          const tree = `tree:${[...has].sort().join(",")}`;
          if (m.tree && tree !== m.tree) {
            reply({ ok: true, data: { status: "main_moved" } });
            return true;
          }
          const pushed = m.commit ?? hex(++seq);
          commits.set(pushed, { has });
          mainSha = pushed;
          git.pushes.push(who);
          reply({ ok: true, data: { status: "merged", commit: pushed, checked: { sha: m.commit ?? pushed, tree, ms: 0 } } });
        }
      }
      return true;
    },
    ["carried-check", "check-jobs", "merge-base", "merge-pin"],
  );

  const ticket = async (label: string) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Ticket ${label}`, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    names.set(t.id, label);
    return t.id;
  };

  const waitFor = async (fn: () => boolean | Promise<boolean>, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return true;
      await new Promise((r) => setTimeout(r, 25)); // test-lines-ok: short poll in live merge-queue replay harness
    }
    return false;
  };

  const startCheckRunner = () => {
    const queue = checkQueue(db);
    const violations: string[] = [];
    const started = new Set<string>();
    let stopped = false;
    let wake: (() => void) | undefined;
    const done = (async () => {
      while (!stopped) {
        await queue.claimNext(null, new Date(), company.id);
        const live = await db.select().from(checkJobs).where(inArray(checkJobs.state, ["queued", "running"]));
        const running = live.filter((j) => j.state === "running");
        for (const p of running.filter((j) => j.kind === "pre_review" && !started.has(j.id))) {
          const reserved = slots >= 2 && running.filter((j) => j.kind === "merge").length >= slots - 1;
          if (!reserved && live.some((m) => m.kind === "merge" && m.state === "queued" && m.queuedAt < p.queuedAt)) violations.push(p.id);
        }
        for (const j of running) {
          started.add(j.id);
          await db.update(checkJobs).set({ state: "passed", exitCode: 0, logTail: "ok", endedAt: new Date() }).where(and(eq(checkJobs.id, j.id), eq(checkJobs.state, "running")));
        }
        if (stopped) break;
        await new Promise<void>((r) => {
          const t = setTimeout(() => {
            wake = undefined;
            r();
          }, 60);
          wake = () => {
            clearTimeout(t);
            wake = undefined;
            r();
          };
        });
      }
    })();
    const stop = async () => {
      stopped = true;
      wake?.();
      await done;
    };
    loops.push(stop);
    return {
      violations,
      started,
      stop,
    };
  };

  const enteredQueue = async (ticketId: string, who: string) => {
    if (git.seen.includes(who)) return true;
    if (await holdView(db, ticketId)) return true;
    const rows = await db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), sql`${activity.detail}->>'event' = 'hold_started'`))
      .limit(1);
    return rows.length > 0;
  };

  return { db, b, req, companyId: company.id, projectId: project.id, git, ticket, waitFor, enteredQueue, startCheckRunner };
}

describe("26-27 Dec 24h merge-queue arrivals replay (BOS-4262 / BOS-3955)", () => {
  // First 12 distinct ticket arrivals from the 26-27 Dec 24h live merge_line window (exceeds max 5 slots so 5+ wait).
  const arrivals = [...new Set(FIXTURE.mergeLine.filter((r) => r.event === "attempt" && r.t).map((r) => r.t))].slice(0, 12);

  for (const slots of [1, 3, 5]) {
    it(`${slots} slot${slots > 1 ? "s" : ""}, no gate fault standing: unchanged behaviour (all land in order, zero fault cards, every queued job starts, no merge check waits behind a later pre-review check)`, async () => {
      const c = await setupReplay(slots);
      const ids: string[] = [];
      for (const who of arrivals) ids.push(await c.ticket(who));
      const queue = checkQueue(c.db);
      const runner = c.startCheckRunner();

      for (let i = 0; i < ids.length; i++) {
        const res = await c.req("POST", `/api/tickets/${ids[i]}/review`, { verdict: "approved" });
        expect([200, 202], res.body).toContain(res.statusCode);
        expect(await c.waitFor(() => c.enteredQueue(ids[i]!, arrivals[i]!), 15_000)).toBe(true);
        if (i % 3 === 0) {
          const preId = await c.ticket(`pre-${i}`);
          await queue.enqueue({ companyId: c.companyId, projectId: c.projectId, ticketId: preId, kind: "pre_review", scope: "quick", commit: `p${i}`, tree: `tree:pre${i}`, priority: 1 });
        }
      }

      expect(await c.waitFor(() => c.git.pushes.length === arrivals.length, 60_000)).toBe(true);
      expect(await c.waitFor(async () => (await c.db.select().from(checkJobs).where(inArray(checkJobs.state, ["queued", "running"]))).length === 0, 15_000)).toBe(true);
      await runner.stop();

      expect(c.git.pushes).toEqual(arrivals);
      expect(runner.violations).toEqual([]);
      const allJobs = await c.db.select().from(checkJobs);
      expect(allJobs.filter((j) => j.state !== "cancelled" && !runner.started.has(j.id))).toEqual([]);
      expect((await c.db.select().from(decisions)).filter((d) => (d.context as { fault?: { kind?: string } }).fault?.kind === "shared-gate-fault")).toHaveLength(0);
      expect((await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("merge-stuck:"))).toHaveLength(0);
    }, 90_000);

    it(`${slots} slot${slots > 1 ? "s" : ""}, push refused partway through: stops on first refusal under one card, holds the rest, resumes in order, every queued job starts, and no merge check waits behind a later pre-review check`, async () => {
      const c = await setupReplay(slots);
      const ids: string[] = [];
      for (const who of arrivals) ids.push(await c.ticket(who));
      const queue = checkQueue(c.db);
      const runner = c.startCheckRunner();

      // First 3 pushes succeed, then the git host refuses pushes.
      c.git.refuse = REFUSED;
      c.git.refuseFrom = 3;

      for (let i = 0; i < ids.length; i++) {
        const res = await c.req("POST", `/api/tickets/${ids[i]}/review`, { verdict: "approved" });
        expect([200, 202], res.body).toContain(res.statusCode);
        expect(await c.waitFor(() => c.enteredQueue(ids[i]!, arrivals[i]!), 15_000)).toBe(true);
        if (i % 3 === 0) {
          const preId = await c.ticket(`pre-${i}`);
          await queue.enqueue({ companyId: c.companyId, projectId: c.projectId, ticketId: preId, kind: "pre_review", scope: "quick", commit: `p${i}`, tree: `tree:pre${i}`, priority: 1 });
        }
      }

      // Stops on the very first refusal after the 3 successes; the remaining 9 wait as "Passed, held" under 1 card.
      expect(await c.waitFor(() => c.git.refused.length === 1, 30_000)).toBe(true);
      expect(
        await c.waitFor(async () => {
          for (const id of ids.slice(3)) if (!(await holdView(c.db, id))) return false;
          return c.b.review.runningMerges().length === 0;
        }, 30_000),
      ).toBe(true);
      expect(c.git.refused).toHaveLength(1);
      const openFaults = (await c.db.select().from(decisions)).filter((d) => (d.context as { fault?: { kind?: string } }).fault?.kind === "shared-gate-fault");
      expect(openFaults).toHaveLength(1);
      expect(openFaults[0]!.status).toBe("open");
      expect((await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("merge-stuck:"))).toHaveLength(0);

      // Host accepts pushes again; advance probe timestamp and releaseHolds resumes all 9 in queue order with no owner step.
      c.git.refuse = null;
      const past = new Date(Date.now() - GATE_FAULT_PROBE_MS - 1000).toISOString();
      await c.db.execute(sql`update decisions set context = jsonb_set(context, '{fault,lastProbeAt}', to_jsonb(${past}::text)) where context->'fault'->>'kind' = 'shared-gate-fault'`);
      await c.b.review.releaseHolds();

      expect(await c.waitFor(() => c.git.pushes.length === arrivals.length, 60_000)).toBe(true);
      expect(await c.waitFor(async () => (await c.db.select().from(checkJobs).where(inArray(checkJobs.state, ["queued", "running"]))).length === 0, 15_000)).toBe(true);
      await runner.stop();

      expect(c.git.pushes).toEqual(arrivals);
      expect(runner.violations).toEqual([]);
      const allJobs = await c.db.select().from(checkJobs);
      expect(allJobs.filter((j) => j.state !== "cancelled" && !runner.started.has(j.id))).toEqual([]);
      const afterFaults = (await c.db.select().from(decisions)).filter((d) => (d.context as { fault?: { kind?: string } }).fault?.kind === "shared-gate-fault");
      expect(afterFaults.map((d) => d.status)).toEqual(["withdrawn"]);
      expect((await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.startsWith("merge-stuck:"))).toHaveLength(0);
    }, 90_000);
  }
});
