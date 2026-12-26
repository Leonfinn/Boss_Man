import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { companies, githubCallCounts, projects, reviewRequests, tickets } from "../src/db/schema.js";
import { buildApp } from "../src/app.js";
import { createCiStop, publishAndWait, rerunFailedJobsWith, type CiTarget } from "../src/services/ci-publish.js";
import { githubCallsService, hourBucket, type GithubCallEvent } from "../src/services/github-calls.js";
import { dataHealthService } from "../src/services/data-health.js";
import { gitHostService, type GitHostConfig } from "../src/services/git-hosts.js";
import {
  ciBudgetWaitWords,
  companyCapReader,
  DEFAULT_GITHUB_WRITES_PER_HOUR,
  githubWriteLimiter,
  projectCapReader,
  publishCiBranch,
  unpublishCiBranch,
  type GithubWriteWait,
} from "../src/services/github-write-limiter.js";
import { mergeQueueService } from "../src/services/merge-queue.js";
import { ciStep } from "../src/services/merge-ci-step.js";
import { holderPhase, mergeState, runningMerges } from "../src/services/merge-status.js";
import { reviewContext } from "../src/services/review-ctx.js";

const HOUR_MS = 3_600_000;
const CFG: GitHostConfig = { kind: "github", apiBase: "https://api.github.com", owner: "example-org", repo: "example-repo" };

/** Polls until `cond()` holds or `timeoutMs` elapses (default 10 s so CI runners under load don't flake). */
async function waitFor(cond: () => boolean, timeoutMs = 10_000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for condition`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** Deterministic virtual timer harness so tests never sleep for an hour or depend on wall-clock speed. */
function fakeClock(startMs = Date.UTC(2025, 0, 15, 10, 0, 0)) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  return {
    now: () => nowMs,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: nowMs + ms, fn });
      return id;
    },
    clearTimer: (h: unknown) => {
      timers.delete(h as number);
    },
    async advanceTo(targetMs: number) {
      while (true) {
        let earliestId: number | null = null;
        let earliestAt = Infinity;
        for (const [id, t] of timers) {
          if (t.at <= targetMs && t.at < earliestAt) {
            earliestAt = t.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        nowMs = Math.max(nowMs, entry.at);
        entry.fn();
        await flushMicrotasks();
      }
      nowMs = Math.max(nowMs, targetMs);
      await flushMicrotasks();
    },
    async flush() {
      await flushMicrotasks();
    },
  };
}

/** Static guard helper exported/tested here so a synthetic bypassing snippet also proves it catches violations. */
function findBypassingGithubWrites(files: Array<{ rel: string; text: string }>): string[] {
  const issues: string[] = [];
  for (const { rel, text } of files) {
    const norm = rel.replace(/\\/g, "/");
    // Strip single-line comments so comments mentioning endpoints or phases don't false-positive.
    const lines = text.split(/\r?\n/);
    lines.forEach((raw, idx) => {
      const code = raw.replace(/(^|\s)\/\/.*$/, "");
      if (norm !== "services/github-write-limiter.ts") {
        if (/phase\s*:\s*["'](publish|unpublish)["']/.test(code)) {
          issues.push(`${norm}:${idx + 1}: direct runner workspace.merge phase "${RegExp.$1}" bypasses publishCiBranch/unpublishCiBranch`);
        }
      }
      if (norm === "services/git-hosts.ts") {
        const writeCall = /\bcall\s*\([^)]*["'](POST|DELETE)["']\s*,\s*`(\/actions\/runs\/[^`]*\/(rerun|rerun-failed-jobs|cancel)|\/git\/refs\/heads\/[^`]*)`/.exec(code);
        if (writeCall && !code.includes("limitedWrite(")) {
          issues.push(`${norm}:${idx + 1}: GitHub write ${writeCall[1]} ${writeCall[2]} is not wrapped in limitedWrite(...)`);
        }
      } else {
        if (/\/actions\/runs\/[^`"'\s]*\/(rerun|rerun-failed-jobs|cancel)/.test(code)) {
          issues.push(`${norm}:${idx + 1}: direct GitHub Actions write URL outside git-hosts.ts`);
        }
        if (/DELETE[^`"'\n]*\/git\/refs\/heads\//.test(code)) {
          issues.push(`${norm}:${idx + 1}: direct GitHub branch delete outside git-hosts.ts`);
        }
      }
    });
  }
  return issues;
}

function walkTs(dir: string, root: string): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full, root));
    else if (entry.name.endsWith(".ts")) out.push({ rel: path.relative(root, full), text: readFileSync(full, "utf8") });
  }
  return out;
}

describe("GitHub write hourly limiter (BOS-4241)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it("criterion 1: with cap N, the (N+1)th write waits and runs in the next hour without dropping or failing", async () => {
    const clock = fakeClock(Date.UTC(2025, 0, 15, 10, 0, 0));
    const limiter = githubWriteLimiter({ defaultCap: 3, windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => limiter.close());

    const ran: Array<{ id: number; at: number }> = [];
    const waits4: Array<GithubWriteWait | null> = [];
    const waits5: Array<GithubWriteWait | null> = [];

    // 3 writes fill hour 1 at 10:00, 10:05, 10:10.
    const r1 = await limiter.run({ kind: "push", token: "GIT_CI_TOKEN" }, async () => { ran.push({ id: 1, at: clock.now() }); return "ok-1"; });
    await clock.advanceTo(Date.UTC(2025, 0, 15, 10, 5, 0));
    const r2 = await limiter.run({ kind: "branch_delete", token: "GIT_CI_TOKEN" }, async () => { ran.push({ id: 2, at: clock.now() }); return "ok-2"; });
    await clock.advanceTo(Date.UTC(2025, 0, 15, 10, 10, 0));
    const r3 = await limiter.run({ kind: "rerun", token: "GIT_CI_TOKEN" }, async () => { ran.push({ id: 3, at: clock.now() }); return "ok-3"; });
    expect([r1, r2, r3]).toEqual(["ok-1", "ok-2", "ok-3"]);

    // 4th and 5th writes arrive at 10:15: both must queue (never fail, never drop).
    await clock.advanceTo(Date.UTC(2025, 0, 15, 10, 15, 0));
    let settled4 = false;
    let settled5 = false;
    const p4 = limiter
      .run({ kind: "push", token: "GIT_CI_TOKEN", onWait: (w) => waits4.push(w) }, async () => { ran.push({ id: 4, at: clock.now() }); return "ok-4"; })
      .then((v) => { settled4 = true; return v; });
    const p5 = limiter
      .run({ kind: "cancel", token: "GIT_CI_TOKEN", onWait: (w) => waits5.push(w) }, async () => { ran.push({ id: 5, at: clock.now() }); return "ok-5"; })
      .then((v) => { settled5 = true; return v; });
    await clock.flush();

    expect(settled4).toBe(false);
    expect(settled5).toBe(false);
    expect(waits4[0]).toEqual({ nextSlotAt: Date.UTC(2025, 0, 15, 11, 0, 0), position: 1 });
    expect(waits5[0]).toEqual({ nextSlotAt: Date.UTC(2025, 0, 15, 11, 5, 0), position: 2 });
    expect(ciBudgetWaitWords(waits4[0]!.nextSlotAt)).toBe("waiting for GitHub budget, next slot at 11:00 UTC");

    // Halfway through the hour neither has run yet.
    await clock.advanceTo(Date.UTC(2025, 0, 15, 10, 59, 59));
    expect(settled4).toBe(false);
    expect(settled5).toBe(false);

    // At 11:00:00, write 1 expires -> write 4 runs immediately, write 5 still waits until 11:05:00.
    await clock.advanceTo(Date.UTC(2025, 0, 15, 11, 0, 0));
    expect(await p4).toBe("ok-4");
    expect(settled4).toBe(true);
    expect(waits4.at(-1)).toBeNull();
    expect(settled5).toBe(false);

    // At 11:05:00, write 2 expires -> write 5 runs and succeeds.
    await clock.advanceTo(Date.UTC(2025, 0, 15, 11, 5, 0));
    expect(await p5).toBe("ok-5");
    expect(settled5).toBe(true);
    expect(waits5.at(-1)).toBeNull();

    expect(ran).toEqual([
      { id: 1, at: Date.UTC(2025, 0, 15, 10, 0, 0) },
      { id: 2, at: Date.UTC(2025, 0, 15, 10, 5, 0) },
      { id: 3, at: Date.UTC(2025, 0, 15, 10, 10, 0) },
      { id: 4, at: Date.UTC(2025, 0, 15, 11, 0, 0) },
      { id: 5, at: Date.UTC(2025, 0, 15, 11, 5, 0) },
    ]);

    const stats = limiter.stats24h();
    expect(stats.total).toBe(5);
    expect(stats.queued).toBe(0);
    expect(stats.byToken).toEqual([
      {
        token: "GIT_CI_TOKEN",
        total: 5,
        lastHour: 3,
        cap: 3,
        queued: 0,
        nextSlotAt: null,
        counts: { push: 2, branch_delete: 1, rerun: 1, cancel: 1 },
      },
    ]);
  });

  it("caps each token independently and defaults to 40 writes an hour", async () => {
    const clock = fakeClock(Date.UTC(2025, 0, 15, 12, 0, 0));
    const limiter = githubWriteLimiter({ windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => limiter.close());
    expect(DEFAULT_GITHUB_WRITES_PER_HOUR).toBe(40);

    // Fill GIT_CI_TOKEN to cap=1; GIT_TOKEN must still run immediately.
    await limiter.run({ kind: "push", token: "GIT_CI_TOKEN", cap: 1 }, async () => "ci-1");
    let ci2Done = false;
    const ci2 = limiter.run({ kind: "push", token: "GIT_CI_TOKEN", cap: 1 }, async () => "ci-2").then((v) => { ci2Done = true; return v; });
    const main1 = await limiter.run({ kind: "branch_delete", token: "GIT_TOKEN", cap: 1 }, async () => "main-1");
    expect(main1).toBe("main-1");
    expect(ci2Done).toBe(false);

    await clock.advanceTo(Date.UTC(2025, 0, 15, 13, 0, 0));
    expect(await ci2).toBe("ci-2");
  });

  it("criterion 2: pushes, branch deletes, re-runs and cancels all go through the same limiter", async () => {
    const clock = fakeClock(Date.UTC(2025, 0, 15, 14, 0, 0));
    const limiter = githubWriteLimiter({ defaultCap: 5, windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => limiter.close());

    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (method === "GET" && url.includes("/actions/runs?head_sha=")) {
        return new Response(JSON.stringify({ workflow_runs: [{ id: 99, head_sha: "abc123", status: "in_progress" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 201 });
    };
    const hosts = gitHostService({ fetch: fakeFetch, writeLimiter: limiter });
    const sendRunner = async (build: (id: string) => Record<string, unknown>) => {
      const payload = build("req-1");
      calls.push(`RUNNER ${String(payload.phase)}`);
      return { status: payload.phase === "publish" ? "published" : "unpublished", branch: "bossman-ci/t1", commit: "abc123", hasWorkflows: true } as never;
    };

    // 1. Push of bossman-ci branch
    await publishCiBranch(limiter, { token: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" }, sendRunner, { projectId: "p1", ticketId: "t1", target: "main", commit: "abc123" });
    // 2. Branch delete via runner unpublish
    await unpublishCiBranch(limiter, { token: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" }, sendRunner, { projectId: "p1", ticketId: "t1", target: "main" });
    // 3. Branch delete via GitHub API
    expect(await hosts.deleteCiBranch(CFG, "tok", "bossman-ci/t2", { tokenName: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" })).toEqual({ ok: true });
    // 4. Workflow re-run via GitHub API (boolean + BOS-4238 detailed answer)
    expect(await hosts.rerunRun(CFG, "tok", 42, { tokenName: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" })).toBe(true);
    expect(await hosts.rerunRunAnswer(CFG, "tok", 43, { tokenName: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" })).toEqual({ ok: true });

    // 5. Cancel (6th write on cap=5) must wait for the next hour and run then!
    let cancelDone = false;
    const cancelP = hosts.cancelRuns(CFG, "tok", "abc123", { tokenName: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" }).then((r) => {
      cancelDone = true;
      return r;
    });
    await clock.flush();
    expect(cancelDone).toBe(false);
    expect(calls.some((c) => c.includes("/actions/runs/99/cancel"))).toBe(false);

    // 6. Rerun failed jobs also queues behind cancel
    let failedRerunDone = false;
    const failedRerunP = hosts.rerunFailedJobs(CFG, "tok", 77, { tokenName: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" }).then((r) => {
      failedRerunDone = true;
      return r;
    });
    await clock.flush();
    expect(failedRerunDone).toBe(false);

    // Advance 1 hour -> both queued writes execute and succeed
    await clock.advanceTo(Date.UTC(2025, 0, 15, 15, 0, 0));
    expect(await cancelP).toEqual({ cancelled: 1, still: 0 });
    expect(await failedRerunP).toEqual({ ok: true });
    expect(calls).toContain("RUNNER publish");
    expect(calls).toContain("RUNNER unpublish");
    expect(calls).toContain("DELETE https://api.github.com/repos/example-org/example-repo/git/refs/heads/bossman-ci/t2");
    expect(calls).toContain("POST https://api.github.com/repos/example-org/example-repo/actions/runs/42/rerun");
    expect(calls).toContain("POST https://api.github.com/repos/example-org/example-repo/actions/runs/43/rerun");
    expect(calls).toContain("POST https://api.github.com/repos/example-org/example-repo/actions/runs/99/cancel");
    expect(calls).toContain("POST https://api.github.com/repos/example-org/example-repo/actions/runs/77/rerun-failed-jobs");

    const stats = limiter.stats24h();
    expect(stats.byToken[0]?.counts).toEqual({ push: 1, branch_delete: 2, rerun: 3, cancel: 1 });
  });

  it("criterion 2 guard: fails if any server file makes a GitHub write bypassing the limiter", () => {
    const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
    const realFiles = walkTs(srcRoot, srcRoot);
    expect(findBypassingGithubWrites(realFiles)).toEqual([]);

    // Prove the guard catches every kind of bypass: direct publish/unpublish, unwrapped git-hosts write, and stray API call.
    const bad = findBypassingGithubWrites([
      { rel: "services/sneaky.ts", text: 'runners.request(id, () => ({ type: "workspace.merge", phase: "publish" }));' },
      { rel: "services/sneaky2.ts", text: 'runners.request(id, () => ({ type: "workspace.merge", phase: "unpublish" }));' },
      { rel: "services/git-hosts.ts", text: 'const r = await call(cfg, token, "POST", `/actions/runs/${id}/rerun`);' },
      { rel: "services/git-hosts.ts", text: 'const r = await call(cfg, token, "DELETE", `/git/refs/heads/${b}`);' },
      { rel: "services/stray.ts", text: 'fetch("https://api.github.com/repos/a/b/actions/runs/1/cancel", { method: "POST" });' },
    ]);
    expect(bad).toHaveLength(5);
  });

  it("reads the project CI cap from the database and persists it via PATCH /api/projects/:id", async () => {
    const opened = await openPglite();
    cleanups.push(opened.close);
    const built = await buildApp({ db: opened.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false });
    cleanups.push(() => built.app.close());
    const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "owner", password: "correct horse battery" } });
    const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
    const co = await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "Acme" } });
    const companyId = (co.json() as { company: { id: string } }).company.id;
    const pr = await built.app.inject({ method: "POST", url: `/api/companies/${companyId}/projects`, headers: { cookie }, payload: { name: "Core" } });
    const projectId = pr.json().id as string;

    // Default is null (falls back to 40)
    expect(pr.json().githubWritesPerHour).toBeNull();

    // Update to 25 writes/hour
    const patched = await built.app.inject({ method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { githubWritesPerHour: 25 } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().githubWritesPerHour).toBe(25);

    // Reject out-of-range values
    const tooHigh = await built.app.inject({ method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { githubWritesPerHour: 501 } });
    expect(tooHigh.statusCode).toBe(400);
    const zero = await built.app.inject({ method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { githubWritesPerHour: 0 } });
    expect(zero.statusCode).toBe(400);

    // Reset to default (null)
    const cleared = await built.app.inject({ method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { githubWritesPerHour: null } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().githubWritesPerHour).toBeNull();
  });

  it("uses projectCapReader to honour a project's configured cap", async () => {
    const { db, close } = await openPglite();
    cleanups.push(close);
    const [co] = await db.insert(companies).values({ name: "Co" }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "P", githubWritesPerHour: 2 }).returning();
    const clock = fakeClock(Date.UTC(2025, 0, 15, 8, 0, 0));
    const limiter = githubWriteLimiter({ capForProject: projectCapReader(db), windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => limiter.close());

    await limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: p!.id }, async () => 1);
    await limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: p!.id }, async () => 2);
    let ran3 = false;
    const p3 = limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: p!.id }, async () => { ran3 = true; return 3; });
    await waitFor(() => limiter.stats24h().queued === 1);
    expect(ran3).toBe(false);
    await clock.advanceTo(Date.UTC(2025, 0, 15, 9, 0, 0));
    expect(await p3).toBe(3);
  });

  // BOS-4424: a company's projects share its GitHub token, so the queue is held to the strictest cap any live project sets,
  // whichever project's write is first, and the Health card shows that same cap.
  it("BOS-4424: holds the company's queue to its strictest project cap and the Health card reports it", async () => {
    const { db, close } = await openPglite();
    cleanups.push(close);
    const [co] = await db.insert(companies).values({ name: "Co", ticketPrefix: "BOS" }).returning();
    const [loose] = await db.insert(projects).values({ companyId: co!.id, name: "Loose", githubWritesPerHour: 5 }).returning();
    const [strict] = await db.insert(projects).values({ companyId: co!.id, name: "Strict", githubWritesPerHour: 2 }).returning();
    const [unset] = await db.insert(projects).values({ companyId: co!.id, name: "Unset" }).returning();
    // An archived project's setting no longer counts, and another company's never does.
    await db.insert(projects).values({ companyId: co!.id, name: "Old", githubWritesPerHour: 1, archivedAt: new Date() });
    const [other] = await db.insert(companies).values({ name: "Other", ticketPrefix: "OTH" }).returning();
    await db.insert(projects).values({ companyId: other!.id, name: "Elsewhere", githubWritesPerHour: 1 });
    expect(await companyCapReader(db)(co!.id)).toBe(2);
    expect(await companyCapReader(db)(other!.id)).toBe(1);

    const clock = fakeClock();
    const limiter = githubWriteLimiter({ capForProject: projectCapReader(db), capForCompany: companyCapReader(db), windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => limiter.close());
    // The looser project's writes come first in the queue; the strict project's cap still holds the third one.
    await limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: loose!.id }, async () => 1);
    await limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: loose!.id }, async () => 2);
    let ran3 = false;
    const p3 = limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: loose!.id }, async () => { ran3 = true; return 3; });
    await waitFor(() => limiter.stats24h().queued === 1);
    expect(ran3).toBe(false);
    // A project with no cap of its own is held to the strictest one too.
    const p4 = limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: unset!.id }, async () => 4);
    await waitFor(() => limiter.stats24h().queued === 2);

    const read = async () => (await dataHealthService(db, { now: () => new Date(clock.now()), githubWrites: limiter }).read()).githubWrites.byToken.find((t) => t.token === "GIT_CI_TOKEN")!;
    expect((await read()).cap).toBe(2);
    // The owner raises the strict project's cap in Settings: the card follows at once, and the waiting writes go without
    // waiting for the next slot, under the new strictest (5). The clock does not move.
    await db.update(projects).set({ githubWritesPerHour: 8 }).where(eq(projects.id, strict!.id));
    expect((await read()).cap).toBe(5);
    expect(await p3).toBe(3);
    expect(await p4).toBe(4);
  });

  it("BOS-4424: after a restart with only older writes, the Health card still reports the strictest cap", async () => {
    const { db, close } = await openPglite();
    cleanups.push(close);
    const [co] = await db.insert(companies).values({ name: "Co", ticketPrefix: "BOS" }).returning();
    const [other] = await db.insert(companies).values({ name: "Other", ticketPrefix: "OTH" }).returning();
    const [proj] = await db.insert(projects).values({ companyId: co!.id, name: "App", githubWritesPerHour: 5 }).returning();
    const [elsewhere] = await db.insert(projects).values({ companyId: other!.id, name: "Elsewhere", githubWritesPerHour: 7 }).returning();

    const clock = fakeClock();
    const hour = new Date(hourBucket(new Date(clock.now())).getTime() - 3 * HOUR_MS);
    const write = { hour, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok", count: 1 };
    await db.insert(githubCallCounts).values([
      { ...write, companyId: co!.id, projectId: proj!.id },
      { ...write, companyId: other!.id, projectId: elsewhere!.id },
    ]);
    const restarted = githubWriteLimiter({ capForProject: projectCapReader(db), capForCompany: companyCapReader(db), windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => restarted.close());
    await restarted.seedFromDb(db, clock.now());

    const health = await dataHealthService(db, { now: () => new Date(clock.now()), githubWrites: restarted }).read();
    expect(health.githubWrites.byToken).toMatchObject([{ token: "GIT_CI_TOKEN", lastHour: 0, cap: 5 }]);
  });

  it("criterion 3: Health API shows last 24 hours' writes per kind and token, and merge gate reports budget waits plainly", async () => {
    const { db, close } = await openPglite();
    cleanups.push(close);
    const [co] = await db.insert(companies).values({ name: "Co", ticketPrefix: "BOS" }).returning();
    const [proj] = await db.insert(projects).values({ companyId: co!.id, name: "App" }).returning();
    const [ticket] = await db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: proj!.id, title: "Budget wait ticket", number: 4241, systemState: "review", risk: "medium" })
      .returning();
    await db.insert(reviewRequests).values({ ticketId: ticket!.id, kind: "code", status: "approved", round: 1 });

    // 1. Health service reports 24-hour counts per kind and token + active queue
    const clock = fakeClock(Date.UTC(2025, 0, 15, 13, 30, 0));
    const limiter = githubWriteLimiter({ defaultCap: 2, windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => limiter.close());
    await limiter.run({ kind: "push", token: "GIT_CI_TOKEN" }, async () => "ok");
    await limiter.run({ kind: "branch_delete", token: "GIT_CI_TOKEN" }, async () => "ok");
    await limiter.run({ kind: "rerun", token: "GIT_TOKEN" }, async () => "ok");
    const queued = limiter.run({ kind: "cancel", token: "GIT_CI_TOKEN" }, async () => "ok");
    await clock.flush();

    const health = await dataHealthService(db, { now: () => new Date(clock.now()), githubWrites: limiter }).read();
    expect(health.githubWrites.total).toBe(3);
    expect(health.githubWrites.queued).toBe(1);
    expect(health.githubWrites.nextSlotAt).toBe(new Date(Date.UTC(2025, 0, 15, 14, 30, 0)).toISOString());
    expect(health.githubWrites.byToken).toEqual([
      {
        token: "GIT_CI_TOKEN",
        total: 2,
        lastHour: 2,
        cap: 2,
        queued: 1,
        nextSlotAt: new Date(Date.UTC(2025, 0, 15, 14, 30, 0)).toISOString(),
        counts: { push: 1, branch_delete: 1, rerun: 0, cancel: 0 },
      },
      {
        token: "GIT_TOKEN",
        total: 1,
        lastHour: 1,
        cap: 2,
        queued: 0,
        nextSlotAt: null,
        counts: { push: 0, branch_delete: 0, rerun: 1, cancel: 0 },
      },
    ]);

    // Release queued write so no dangling promise remains
    await clock.advanceTo(Date.UTC(2025, 0, 15, 14, 30, 0));
    await queued;

    // 2. Merge gate (mergeState, holderPhase, runningMerges, mergeQueueService) says "waiting for GitHub budget, next slot at HH:MM UTC"
    const ctx = reviewContext(db, { runners: {} as never, work: {} as never, loops: {} as never });
    const since = Date.UTC(2025, 0, 15, 13, 35, 0);
    const nextSlotAt = Date.UTC(2025, 0, 15, 14, 30, 0);
    ctx.landings.set(ticket!.id, { state: "running", startedAt: new Date(since).toISOString(), command: null, startedBy: "Boss Man" });
    ctx.landingBeat.set(ticket!.id, Date.now());
    ctx.ciBudgetWaits.set(ticket!.id, { since, nextSlotAt });

    const self = {
      landing: async (id: string) => ({ state: "running" as const, startedAt: new Date(since).toISOString(), startedBy: "Boss Man", stale: false, phase: "checking" as const }),
    } as never;
    expect(await mergeState.call(self, ctx, ticket!.id)).toBe("merge waiting for GitHub budget, next slot at 14:30 UTC");
    expect(holderPhase(ctx, ticket!.id)).toBe("waiting for GitHub budget, next slot at 14:30 UTC");

    const live = runningMerges.call(self, ctx);
    expect(live[0]?.ciBudget).toEqual({
      since: new Date(since).toISOString(),
      nextSlotAt: new Date(nextSlotAt).toISOString(),
    });

    const mq = mergeQueueService(db, {
      runningMerges: () => live,
      runningChecks: async () => [],
      queueStatus: async () => ({ slots: 2, running: 0, waiting: 0 }),
      limit: async () => 2,
      now: () => new Date(Date.UTC(2025, 0, 15, 13, 40, 0)),
    });
    const view = await mq.get(co!.id);
    expect(view.waiting).toHaveLength(1);
    expect(view.waiting[0]?.label).toBe("waiting for GitHub budget, next slot at 14:30 UTC");
  });

  it("stops a queued CI publish immediately when the merge stops, without pushing or spending a slot", async () => {
    const clock = fakeClock(Date.UTC(2025, 0, 15, 16, 0, 0));
    const limiter = githubWriteLimiter({ defaultCap: 1, windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => limiter.close());

    // Fill the 1-write cap for GIT_CI_TOKEN.
    await limiter.run({ kind: "push", token: "GIT_CI_TOKEN" }, async () => "first");

    let published = 0;
    const waits: Array<GithubWriteWait | null> = [];
    const stop = createCiStop();
    const waitP = publishAndWait(
      {
        hosts: {
          ciStatus: async () => ({ state: "passed", waiting: [], failed: [], billing: false }),
          workflowRuns: async () => [],
          rerunRun: async () => true,
        },
        target: { cfg: CFG, token: "tok", actionsToken: "ci-tok" },
        timing: { pollMs: 5, graceMs: 100, ceilingMs: 1_000, retryMs: 5 },
        publish: (commit) =>
          publishCiBranch(
            limiter,
            { token: "GIT_CI_TOKEN", onWait: (w) => waits.push(w), signal: stop.signal },
            async () => {
              published++;
              return { status: "published", branch: "bossman-ci/t1", commit, hasWorkflows: true };
            },
            { projectId: "p1", ticketId: "t1", target: "main", commit },
          ),
        announce: async () => undefined,
      },
      { commit: "deadbeef", tree: "tree1", targetSha: "mainsha" },
      stop,
    );
    await clock.flush();
    expect(waits).toEqual([{ nextSlotAt: Date.UTC(2025, 0, 15, 17, 0, 0), position: 1 }]);
    expect(limiter.stats24h().queued).toBe(1);

    // Local check fails or merge restacks -> stop.stopped = true aborts the queued wait at once.
    stop.stopped = true;
    expect(await waitP).toEqual({ kind: "stopped" });
    expect(published).toBe(0);
    expect(waits.at(-1)).toBeNull();
    expect(limiter.stats24h().queued).toBe(0);
    expect(limiter.stats24h().total).toBe(1);
  });

  it("does not immediately time out on ciAfterGatePassMs when the local check passed during a budget wait", async () => {
    const stop = createCiStop();
    // Simulate the local gate check having passed 50 minutes BEFORE the budget slot opened and the push ran.
    stop.ownPassedAt = Date.now() - 50 * 60_000;
    let polls = 0;
    const out = await publishAndWait(
      {
        hosts: {
          ciStatus: async (_cfg, _tok, sha) => {
            if (sha === "mainsha") return { state: "passed", waiting: [], failed: [], billing: false };
            polls++;
            return polls === 1 ? { state: "pending", waiting: ["check"], failed: [], billing: false } : { state: "passed", waiting: [], failed: [], billing: false };
          },
          workflowRuns: async () => [],
          rerunRun: async () => true,
        },
        target: { cfg: CFG, token: "tok", actionsToken: "ci-tok" },
        timing: { pollMs: 5, graceMs: 1_000, ceilingMs: 60_000, retryMs: 5, afterGatePassMs: 30_000 },
        publish: async (commit) => ({ status: "published", branch: "bossman-ci/t2", commit, hasWorkflows: true }),
        announce: async () => undefined,
      },
      { commit: "cafebabe", tree: "tree2", targetSha: "mainsha" },
      stop,
    );
    expect(out).toEqual({ kind: "passed" });
    expect(polls).toBe(2);
  });

  it("cooperates with BOS-4245 onCall counting: queues over-cap writes without recording aborted ones", async () => {
    const clock = fakeClock(Date.UTC(2025, 0, 15, 17, 0, 0));
    const limiter = githubWriteLimiter({ defaultCap: 1, windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => limiter.close());
    const recorded: GithubCallEvent[] = [];
    const hosts = gitHostService({
      writeLimiter: limiter,
      onCall: (ev) => {
        recorded.push(ev);
      },
      fetch: (async () => new Response("{}", { status: 201, headers: { "content-type": "application/json" } })) as typeof fetch,
    });
    const cfg: GitHostConfig = { ...CFG, companyId: "co-1", projectId: "proj-1" };
    const target = { cfg, token: "tok", actionsToken: "ci-tok", companyId: "co-1", projectId: "proj-1" };

    // First write consumes the 1/hour GIT_CI_TOKEN slot and records one BOS-4245 call.
    expect(await rerunFailedJobsWith(hosts, target, 101)).toEqual({ ok: true });
    expect(recorded).toEqual([{ companyId: "co-1", projectId: "proj-1", tokenName: "GIT_CI_TOKEN", kind: "rerun", result: "ok" }]);

    // Second write queues; aborting it while queued must not hit GitHub or record a BOS-4245 call.
    const ac = new AbortController();
    const abortedP = rerunFailedJobsWith(hosts, target, 102, ac.signal);
    const queuedP = rerunFailedJobsWith(hosts, target, 103);
    await clock.flush();
    expect(recorded).toHaveLength(1);
    ac.abort();
    expect((await abortedP).ok).toBe(false);
    expect(recorded).toHaveLength(1);

    // Advancing the hour opens the slot for the remaining queued write and records it once.
    await clock.advanceTo(clock.now() + HOUR_MS);
    expect(await queuedP).toEqual({ ok: true });
    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toEqual({ companyId: "co-1", projectId: "proj-1", tokenName: "GIT_CI_TOKEN", kind: "rerun", result: "ok" });
  });

  it("cooperates with BOS-4325 live setting change: turning CI off while queued on write budget aborts cleanly with zero GitHub writes", async () => {
    const { db, close } = await openPglite();
    cleanups.push(close);
    const [co] = await db.insert(companies).values({ name: "Co", ticketPrefix: "BOS" }).returning();
    const [proj] = await db.insert(projects).values({ companyId: co!.id, name: "App", githubWritesPerHour: 1, githubCi: "every_merge" }).returning();
    const [ticket] = await db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: proj!.id, title: "Live CI off during budget wait", number: 4325, systemState: "review", risk: "medium" })
      .returning();

    const clock = fakeClock(Date.UTC(2025, 0, 15, 18, 0, 0));
    const limiter = githubWriteLimiter({ capForProject: projectCapReader(db), windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => limiter.close());

    // Fill the project's 1/hour GIT_CI_TOKEN write budget so the next publish queues.
    await limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: proj!.id }, async () => "filled");

    const runnerAsks: unknown[] = [];
    const cancelCalls: unknown[] = [];
    const ctx = reviewContext(db, {
      runners: { can: () => true } as never,
      work: {} as never,
      loops: {} as never,
      githubWrites: limiter,
      gitCiToken: async () => "ci-tok",
      gitHosts: {
        ciStatus: async () => ({ state: "passed", waiting: [], failed: [], billing: false }),
        workflowRuns: async () => [],
        rerunRun: async () => true,
        cancelRuns: async (...args: unknown[]) => {
          cancelCalls.push(args);
          return { cancelled: 0, still: 0 };
        },
      } as never,
    });
    const customCtx = {
      ...ctx,
      prTarget: async () => ({ cfg: CFG, token: "main-tok" }),
      ciTiming: { pollMs: 5, graceMs: 1_000, ceilingMs: 60_000, retryMs: 5, afterGatePassMs: 30_000 },
    };
    const attempt = {
      t: ticket!,
      ticketId: ticket!.id,
      opts: undefined,
      runner: { id: "runner-1" },
      repoUrl: "https://github.com/example-org/example-repo",
      defaultBranch: "main",
      verifyCommand: null,
      landing: "direct" as const,
      gitHost: "github" as const,
      gitApiBase: null,
      touch: async () => undefined,
      inReview: async () => true,
      leftReview: async () => false,
      ask: async (build: (id: string) => unknown) => {
        const req = build("req-1");
        runnerAsks.push(req);
        return { status: "published", branch: "bossman-ci/t", commit: "deadbeef", hasWorkflows: true };
      },
      sendBack: async () => null,
      keepBounce: async () => undefined,
      whileActive: async <T>(work: () => Promise<T>) => work(),
      readDiff: async () => null,
      changed: null,
      askMerge: async () => ({ status: "merged", commit: "deadbeef" }),
      checks: [],
      combinedCommand: null,
      named: (c: string) => c,
      kindOf: () => "verify" as const,
      timedCheck: async <T>(_c: string, _w: unknown, _s: unknown, _v: unknown, work: () => Promise<T>) => work(),
      checkFailed: async () => ({ outcome: "verify_failed" as const, delivered: null, detail: null }),
      checkPrio: 1,
      serverChecks: false,
      ci: null as CiTarget | null,
      flakyCheck: null,
    };

    const parts = await ciStep.call({} as never, customCtx as never, attempt as never);
    // ciNow() preserves companyId/projectId on resolved CiTarget so Actions writes hit the project's hourly cap.
    expect(attempt.ci?.companyId).toBe(co!.id);
    expect(attempt.ci?.projectId).toBe(proj!.id);

    // Publish enters the budget wait queue and populates ciBudgetWaits without touching the runner.
    const stop = createCiStop();
    const waitP = parts.publishAndWait({ commit: "deadbeef", tree: "tree1", targetSha: "mainsha" }, stop);
    await waitFor(() => ctx.ciBudgetWaits.has(ticket!.id));
    expect(ctx.ciBudgetWaits.get(ticket!.id)?.nextSlotAt).toBe(Date.UTC(2025, 0, 15, 19, 0, 0));
    expect(runnerAsks).toEqual([]);
    expect(parts.hasPushedCi()).toBe(false);

    // Owner sets the project's GitHub CI to something other than "Every merge" (BOS-4370): stop.disabled + stop.stopped aborts the
    // queued push immediately with zero runner pushes, zero cancel calls, zero unpublish calls, and cleared budget wait state.
    await db.update(projects).set({ githubCi: "off" }).where(eq(projects.id, proj!.id));
    stop.disabled = true;
    stop.stopped = true;
    expect(await waitP).toEqual({ kind: "stopped" });
    expect(ctx.ciBudgetWaits.has(ticket!.id)).toBe(false);
    expect(runnerAsks).toEqual([]);
    expect(cancelCalls).toEqual([]);
    expect(parts.hasPushedCi()).toBe(false);
    expect(limiter.stats24h().queued).toBe(0);

    // A subsequent publishAndWait after untick stops immediately without queueing or pushing.
    const stop2 = createCiStop();
    expect(await parts.publishAndWait({ commit: "cafebabe", tree: "tree2", targetSha: "mainsha" }, stop2)).toEqual({ kind: "stopped" });
    expect(stop2.disabled).toBe(true);
    expect(runnerAsks).toEqual([]);
    expect(limiter.stats24h().queued).toBe(0);
  });

  it("criterion 5 (restarts): seeds the rolling 1-hour budget and reads 24-hour Health counts from github_call_counts", async () => {
    const { db, close } = await openPglite();
    cleanups.push(close);
    const [co] = await db.insert(companies).values({ name: "Co", ticketPrefix: "BOS" }).returning();
    const [proj] = await db.insert(projects).values({ companyId: co!.id, name: "App", githubWritesPerHour: 3 }).returning();

    // Server clock after restart: 2025-01-15 14:20 UTC.
    const bootAt = Date.UTC(2025, 0, 15, 14, 20, 0);
    const calls = githubCallsService(db, { now: () => new Date(bootAt) });

    // 25 hours ago (must be excluded from 24-hour Health counts).
    await calls.record({ companyId: co!.id, projectId: proj!.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok", at: new Date(Date.UTC(2025, 0, 14, 13, 10, 0)) });
    // 5 hours ago (included in 24-hour Health counts, outside rolling 1-hour budget).
    for (let i = 0; i < 4; i++) {
      await calls.record({ companyId: co!.id, projectId: proj!.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok", at: new Date(Date.UTC(2025, 0, 15, 9, 15, 0)) });
    }
    for (let i = 0; i < 2; i++) {
      await calls.record({ companyId: co!.id, projectId: proj!.id, tokenName: "GIT_TOKEN", kind: "rerun", result: "ok", at: new Date(Date.UTC(2025, 0, 15, 9, 20, 0)) });
    }
    // Current UTC hour before restart: 3 GIT_CI_TOKEN writes fill the project's cap of 3.
    await calls.record({ companyId: co!.id, projectId: proj!.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok", at: new Date(Date.UTC(2025, 0, 15, 14, 5, 0)) });
    await calls.record({ companyId: co!.id, projectId: proj!.id, tokenName: "GIT_CI_TOKEN", kind: "branch_delete", result: "ok", at: new Date(Date.UTC(2025, 0, 15, 14, 10, 0)) });
    await calls.record({ companyId: co!.id, projectId: proj!.id, tokenName: "GIT_CI_TOKEN", kind: "cancel", result: "refused", at: new Date(Date.UTC(2025, 0, 15, 14, 15, 0)) });
    // Reads and non-CI tokens in the same hour must NOT consume write budget or appear on the writes Health card.
    await db.insert(githubCallCounts).values([
      { companyId: co!.id, projectId: proj!.id, hour: hourBucket(new Date(bootAt)), tokenName: "GIT_CI_TOKEN", kind: "read", result: "ok", count: 50 },
      { companyId: co!.id, projectId: proj!.id, hour: hourBucket(new Date(bootAt)), tokenName: "GITHUB_WATCH_TOKEN", kind: "push", result: "ok", count: 10 },
    ]);

    // Simulate a server restart: brand-new limiter instance seeded from github_call_counts.
    const clock = fakeClock(bootAt);
    const restarted = githubWriteLimiter({ capForProject: projectCapReader(db), windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => restarted.close());
    expect(await restarted.seedFromDb(db)).toBe(3);

    // 4th write right after restart must queue (not burst because the process restarted).
    let ran4 = false;
    const waits: Array<GithubWriteWait | null> = [];
    const p4 = restarted.run(
      { kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: proj!.id, onWait: (w) => waits.push(w) },
      async () => {
        ran4 = true;
        await calls.record({ companyId: co!.id, projectId: proj!.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok", at: new Date(clock.now()) });
        return "after-wait";
      },
    );
    await waitFor(() => waits.length > 0);
    expect(ran4).toBe(false);
    expect(waits[0]?.position).toBe(1);
    expect(waits[0]!.nextSlotAt).toBeGreaterThan(Date.UTC(2025, 0, 15, 15, 0, 0));
    expect(waits[0]!.nextSlotAt).toBeLessThanOrEqual(Date.UTC(2025, 0, 15, 15, 20, 0));

    // Health card reads the full last 24 hours from github_call_counts and merges live seeded lastHour + queued state.
    const healthBefore = await dataHealthService(db, { now: () => new Date(clock.now()), githubWrites: restarted }).read();
    expect(healthBefore.githubWrites.total).toBe(9);
    expect(healthBefore.githubWrites.queued).toBe(1);
    expect(healthBefore.githubWrites.byToken).toEqual([
      {
        token: "GIT_CI_TOKEN",
        total: 7,
        lastHour: 3,
        cap: 3,
        queued: 1,
        nextSlotAt: new Date(waits[0]!.nextSlotAt).toISOString(),
        counts: { push: 5, branch_delete: 1, rerun: 0, cancel: 1 },
      },
      {
        token: "GIT_TOKEN",
        total: 2,
        lastHour: 0,
        cap: DEFAULT_GITHUB_WRITES_PER_HOUR,
        queued: 0,
        nextSlotAt: null,
        counts: { push: 0, branch_delete: 0, rerun: 2, cancel: 0 },
      },
    ]);

    // Advancing to the reopened slot runs the queued write and records it once without double-counting in Health.
    await clock.advanceTo(waits[0]!.nextSlotAt);
    expect(await p4).toBe("after-wait");
    expect(ran4).toBe(true);
    const healthAfter = await dataHealthService(db, { now: () => new Date(clock.now()), githubWrites: restarted }).read();
    expect(healthAfter.githubWrites.total).toBe(10);
    expect(healthAfter.githubWrites.queued).toBe(0);
    expect(healthAfter.githubWrites.byToken[0]?.counts).toEqual({ push: 6, branch_delete: 1, rerun: 0, cancel: 1 });
  });

  it("criterion 5 (restarts across hour boundary): retains previous UTC hour tail when booting shortly after :00", async () => {
    const { db, close } = await openPglite();
    cleanups.push(close);
    const [co] = await db.insert(companies).values({ name: "Co" }).returning();
    const [proj] = await db.insert(projects).values({ companyId: co!.id, name: "App", githubWritesPerHour: 4 }).returning();

    // 4 writes happened in the 13:00 UTC hour, and the server restarts at 14:05 UTC.
    await db.insert(githubCallCounts).values({
      companyId: co!.id,
      projectId: proj!.id,
      hour: new Date(Date.UTC(2025, 0, 15, 13, 0, 0)),
      tokenName: "GIT_CI_TOKEN",
      kind: "push",
      result: "ok",
      count: 4,
    });

    const clock = fakeClock(Date.UTC(2025, 0, 15, 14, 5, 0));
    const restarted = githubWriteLimiter({ capForProject: projectCapReader(db), windowMs: HOUR_MS, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    cleanups.push(() => restarted.close());
    await restarted.seedFromDb(db);

    // All 4 spread timestamps in (13:00, 14:00) are at 13:12, 13:24, 13:36, 13:48 (> 13:05 cutoff), so the 5th write waits until 14:12.
    let ran = false;
    const p = restarted.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: co!.id, projectId: proj!.id }, async () => {
      ran = true;
      return "ok";
    });
    await waitFor(() => restarted.stats24h().queued === 1);
    expect(ran).toBe(false);
    expect(restarted.stats24h().queued).toBe(1);

    await clock.advanceTo(Date.UTC(2025, 0, 15, 14, 12, 0));
    expect(await p).toBe("ok");
    expect(ran).toBe(true);
  });

  it("seeds githubWrites automatically inside buildApp on boot", async () => {
    const opened = await openPglite();
    cleanups.push(opened.close);
    const [co] = await opened.db.insert(companies).values({ name: "BootCo" }).returning();
    const bootAt = new Date(Date.UTC(2025, 0, 15, 16, 10, 0));
    await opened.db.insert(githubCallCounts).values({
      companyId: co!.id,
      projectId: "",
      hour: hourBucket(bootAt),
      tokenName: "GIT_CI_TOKEN",
      kind: "push",
      result: "ok",
      count: 7,
    });

    const built = await buildApp({
      db: opened.db,
      master: { version: 1, key: randomBytes(32) },
      secureCookies: false,
      tickOnWake: false,
      now: () => bootAt,
    });
    cleanups.push(() => built.app.close());

    const stats = built.githubWrites.stats24h(bootAt.getTime());
    expect(stats.byToken).toEqual([
      expect.objectContaining({ token: "GIT_CI_TOKEN", lastHour: 7 }),
    ]);
  });
});
