// BOS-4318: at most 4 git pushes in any 60 seconds to one GitHub repository, whichever token sends them,
// counting test-branch pushes, branch deletes and pushes to main; a 5th push waits and is sent (never dropped),
// a batch of 5 merges still completes, and the log says when a push waited and for how long.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "15";
  process.env.BOSSMAN_MERGE_RETARGET_MS = "15";
  process.env.BOSSMAN_TRAIN_TRIAL_MIN_MS = "15";
});

import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkJobs, companies, deploys, projects, runners as runnersTable, settings, tickets } from "../src/db/schema.js";
import { deploysService } from "../src/services/deploys.js";
import { gitHostService, type GitHostConfig } from "../src/services/git-hosts.js";
import {
  DEFAULT_GITHUB_PUSHES_PER_MINUTE,
  githubWriteLimiter,
  publishCiBranch,
  PUSH_RATE_WINDOW_MS,
  unpublishCiBranch,
} from "../src/services/github-write-limiter.js";
import { resetTrains } from "../src/services/merge-train.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const GITHUB_CFG: GitHostConfig = { kind: "github", apiBase: "https://api.github.com", owner: "example-org", repo: "example-repo" };
const GITEA_CFG: GitHostConfig = { kind: "gitea", apiBase: "https://git.example.com/api/v1", owner: "example-org", repo: "example-repo" };
const DIFF: WorkspaceDiff = {
  baseCommit: "a".repeat(40),
  head: "b".repeat(40),
  commits: [{ sha: "b".repeat(40), subject: "Work" }],
  files: [{ path: "src/a.ts", added: 1, removed: 0 }],
  diff: "diff --git a/src/a.ts b/src/a.ts",
  truncated: false,
};

function fakeClock(startMs = Date.UTC(2025, 0, 15, 10, 0, 0)) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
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

/** Asserts that no half-open window `[t, t + windowMs)` contains more than `max` timestamps. */
function maxInRollingWindow(timestamps: number[], windowMs: number): number {
  const sorted = [...timestamps].sort((a, b) => a - b);
  let best = 0;
  let j = 0;
  for (let i = 0; i < sorted.length; i++) {
    while (j < sorted.length && sorted[j]! - sorted[i]! < windowMs) j++;
    best = Math.max(best, j - i);
  }
  return best;
}

/** Static guard checking every server git-push call site passes repo / routes through the per-repo push limiter. */
function findBypassingGithubPushes(files: Array<{ rel: string; text: string }>): string[] {
  const issues: string[] = [];
  for (const { rel, text } of files) {
    const norm = rel.replace(/\\/g, "/");
    const lines = text.split(/\r?\n/);
    lines.forEach((raw, idx) => {
      const code = raw.replace(/(^|\s)\/\/.*$/, "");
      // Check publishCiBranch / unpublishCiBranch calls outside github-write-limiter.ts carry `repo` nearby.
      if (norm !== "services/github-write-limiter.ts") {
        if (/\b(?:publishCiBranch|unpublishCiBranch)\s*\(/.test(code)) {
          const snippet = lines.slice(Math.max(0, idx - 4), Math.min(lines.length, idx + 10)).join("\n");
          if (!/\brepo\s*:/.test(snippet) && !/\bwriteMeta\b/.test(snippet)) {
            issues.push(`${norm}:${idx + 1}: publishCiBranch/unpublishCiBranch call does not pass repo`);
          }
        }
        if (/type:\s*["']workspace\.push["']/.test(code) && !lines.slice(Math.max(0, idx - 1), idx + 1).join(" ").includes("recordMainPush")) {
          issues.push(`${norm}:${idx + 1}: workspace.push is not wrapped in recordMainPush`);
        }
        if (/type:\s*["']workspace\.adoptMerge["']/.test(code)) {
          const snippet = lines.slice(Math.max(0, idx - 3), Math.min(lines.length, idx + 4)).join("\n");
          if (!/\brunPush\s*\(/.test(snippet)) {
            issues.push(`${norm}:${idx + 1}: workspace.adoptMerge is not wrapped in runPush`);
          }
        }
        if (/type:\s*["']workspace\.tag["']/.test(code)) {
          const snippet = lines.slice(Math.max(0, idx - 3), Math.min(lines.length, idx + 4)).join("\n");
          if (!/\brunGithubPush\s*\(/.test(snippet)) {
            issues.push(`${norm}:${idx + 1}: workspace.tag is not wrapped in runGithubPush`);
          }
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

describe("GitHub per-repository 4-pushes-per-minute cap (BOS-4318)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it("criterion 1 & 3: caps git pushes at 4 in any 60 seconds per repo across test-branch pushes, branch deletes and pushes to main with either token, and logs waits", async () => {
    expect(DEFAULT_GITHUB_PUSHES_PER_MINUTE).toBe(4);
    expect(PUSH_RATE_WINDOW_MS).toBe(MINUTE_MS);

    const t0 = Date.UTC(2025, 0, 15, 10, 0, 0);
    const clock = fakeClock(t0);
    const logs: string[] = [];
    const limiter = githubWriteLimiter({
      windowMs: HOUR_MS,
      defaultCap: 40,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: (m) => logs.push(m),
    });
    cleanups.push(() => limiter.close());

    const sent: Array<{ label: string; repo: string; token: string; at: number }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "DELETE" && url.includes("/git/refs/heads/")) {
        const branch = url.split("/git/refs/heads/")[1]!;
        const token = String((init?.headers as Record<string, string>)?.authorization ?? "").includes("ci-tok") ? "GIT_CI_TOKEN" : "GIT_TOKEN";
        sent.push({ label: `api-delete:${branch}`, repo: "example-org/example-repo", token, at: clock.now() });
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.includes("/actions/runs?head_sha=")) {
        return new Response(JSON.stringify({ workflow_runs: [{ id: 77, head_sha: "sha1", status: "in_progress" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 201 });
    };
    const hosts = gitHostService({ fetch: fakeFetch, writeLimiter: limiter });
    const sendRunner = (label: string, repo: string, token: string) => async (build: (id: string) => Record<string, unknown>) => {
      const payload = build("req-1");
      sent.push({ label: `${label}:${String(payload.phase)}`, repo, token, at: clock.now() });
      return { status: payload.phase === "publish" ? "published" : "unpublished", branch: "bossman-ci/t1", commit: "abc123", hasWorkflows: true } as never;
    };

    // Push 1 (t=0s): test-branch push with GIT_CI_TOKEN
    await publishCiBranch(limiter, { token: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1", repo: "example-org/example-repo" }, sendRunner("ci-push-1", "example-org/example-repo", "GIT_CI_TOKEN"), {
      projectId: "p1",
      ticketId: "t1",
      target: "main",
      commit: "sha1",
    });

    // Push 2 (t=5s): runner branch delete with GIT_CI_TOKEN (mixed case repo name must normalize to the same bucket)
    await clock.advanceTo(t0 + 5_000);
    await unpublishCiBranch(limiter, { token: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1", repo: "Example-Org/Example-Repo" }, sendRunner("runner-del-2", "example-org/example-repo", "GIT_CI_TOKEN"), {
      projectId: "p1",
      ticketId: "t1",
      target: "main",
    });

    // Push 3 (t=10s): REST API branch delete with GIT_CI_TOKEN
    await clock.advanceTo(t0 + 10_000);
    expect(await hosts.deleteCiBranch(GITHUB_CFG, "ci-tok", "bossman-ci/t2", { tokenName: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" })).toEqual({ ok: true });

    // Push 4 (t=15s): push to main with GIT_TOKEN
    await clock.advanceTo(t0 + 15_000);
    await limiter.runPush({ repo: "example-org/example-repo", token: "GIT_TOKEN", kind: "push" }, async () => {
      sent.push({ label: "main-push-4", repo: "example-org/example-repo", token: "GIT_TOKEN", at: clock.now() });
      return "merged-4";
    });

    // Actions API writes (rerun & cancel) are NOT git pushes and must still proceed immediately.
    await clock.advanceTo(t0 + 16_000);
    expect(await hosts.rerunRun(GITHUB_CFG, "ci-tok", 77, { tokenName: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" })).toBe(true);
    expect((await hosts.cancelRuns(GITHUB_CFG, "ci-tok", "sha1", { tokenName: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1" })).cancelled).toBe(1);

    // A push to a DIFFERENT GitHub repository must NOT be delayed by example-org/example-repo.
    await clock.advanceTo(t0 + 17_000);
    await limiter.runPush({ repo: "example-org/other-repo", token: "GIT_TOKEN", kind: "push" }, async () => {
      sent.push({ label: "other-repo-push", repo: "example-org/other-repo", token: "GIT_TOKEN", at: clock.now() });
      return "ok";
    });
    expect(sent.some((s) => s.label === "other-repo-push" && s.at === t0 + 17_000)).toBe(true);
    expect(logs).toEqual([]);

    // Pushes 5, 6, 7 arrive inside the same 60 seconds for example-org/example-repo (both tokens, all kinds).
    let done5 = false;
    let done6 = false;
    let done7 = false;

    await clock.advanceTo(t0 + 20_000);
    const p5 = limiter
      .runPush({ repo: "example-org/example-repo", token: "GIT_TOKEN", kind: "push" }, async () => {
        sent.push({ label: "main-push-5", repo: "example-org/example-repo", token: "GIT_TOKEN", at: clock.now() });
        return "merged-5";
      })
      .then((v) => {
        done5 = true;
        return v;
      });
    await clock.flush();

    await clock.advanceTo(t0 + 22_000);
    const p6 = publishCiBranch(limiter, { token: "GIT_CI_TOKEN", companyId: "c1", projectId: "p1", repo: "example-org/example-repo" }, sendRunner("ci-push-6", "example-org/example-repo", "GIT_CI_TOKEN"), {
      projectId: "p1",
      ticketId: "t6",
      target: "main",
      commit: "sha6",
    }).then((v) => {
      done6 = true;
      return v;
    });
    await clock.flush();

    await clock.advanceTo(t0 + 25_000);
    const p7 = hosts.deleteCiBranch(GITHUB_CFG, "owner-tok", "bossman-ci/t7", { tokenName: "GIT_TOKEN", companyId: "c1", projectId: "p1" }).then((v) => {
      done7 = true;
      return v;
    });
    await clock.flush();

    // At 59.999 s after push 1, none of pushes 5, 6, 7 may be sent yet.
    await clock.advanceTo(t0 + 59_999);
    expect([done5, done6, done7]).toEqual([false, false, false]);

    // At 60.000 s (60 s after push 1), push 5 is sent; pushes 6 and 7 still wait.
    await clock.advanceTo(t0 + 60_000);
    expect(await p5).toBe("merged-5");
    expect([done5, done6, done7]).toEqual([true, false, false]);

    // At 65.000 s (60 s after push 2), push 6 is sent; push 7 still waits.
    await clock.advanceTo(t0 + 65_000);
    expect((await p6).status).toBe("published");
    expect([done5, done6, done7]).toEqual([true, true, false]);

    // At 70.000 s (60 s after push 3), push 7 is sent.
    await clock.advanceTo(t0 + 70_000);
    expect(await p7).toEqual({ ok: true });
    expect([done5, done6, done7]).toEqual([true, true, true]);

    // Rolling 60-second invariant: never more than 4 pushes to example-org/example-repo in any 60 s window.
    const repoTimes = sent.filter((s) => s.repo === "example-org/example-repo").map((s) => s.at);
    expect(repoTimes).toEqual([t0, t0 + 5_000, t0 + 10_000, t0 + 15_000, t0 + 60_000, t0 + 65_000, t0 + 70_000]);
    expect(maxInRollingWindow(repoTimes, MINUTE_MS)).toBeLessThanOrEqual(4);

    // Criterion 3: logs record when each waited push waited and for how long (40s, 43s, 45s).
    expect(logs.some((l) => l.includes("github push limit:") && l.includes("example-org/example-repo") && l.includes("GIT_TOKEN") && l.includes("40.0s (40000 ms)"))).toBe(true);
    expect(logs.some((l) => l.includes("github push limit:") && l.includes("example-org/example-repo") && l.includes("GIT_CI_TOKEN") && l.includes("43.0s (43000 ms)"))).toBe(true);
    expect(logs.some((l) => l.includes("github push limit:") && l.includes("example-org/example-repo") && l.includes("branch_delete") && l.includes("45.0s (45000 ms)"))).toBe(true);
  });

  it("criterion 2 & 3: a batch of five merges (test-branch pushes, pushes to main and CI branch deletes) stays within 4 pushes per window, completes all five, and logs waits via the server logger", async () => {
    resetTrains();
    const { db, close } = await openPglite();
    cleanups.push(close);

    const logLines: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line.trim()) logLines.push(line);
        }
        cb();
      },
    });

    const PUSH_WINDOW_MS = 3_000;
    const pushEvents: Array<{ kind: "ci_push" | "main_push" | "branch_delete"; who: string; at: number }> = [];
    const ciBranches = new Map<string, string>(); // branch -> sha
    const pushedCommits = new Map<string, { id: number }>();
    let nextRunId = 100;

    // Minimal git model tracking main and prepared commits.
    let seq = 1;
    const hex = (n: number) => n.toString(16).padStart(40, "0");
    let mainSha = hex(seq++);
    const commits = new Map<string, { base: string | null; has: string[] }>([[mainSha, { base: null, has: [] }]]);
    const treeOf = (has: string[]) => `tree:${[...has].sort().join(",")}`;
    const hasOf = (sha: string) => commits.get(sha)?.has ?? [];
    const onMain = (sha: string) => {
      for (let x: string | null = sha; x; x = commits.get(x)?.base ?? null) if (x === mainSha) return true;
      return false;
    };

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (method === "GET" && url.includes("/git/matching-refs/heads/bossman-ci/")) {
        const refs = [...ciBranches.entries()].map(([branch, sha]) => ({ ref: `refs/heads/${branch}`, object: { sha } }));
        return json(200, refs);
      }
      if (method === "DELETE" && url.includes("/git/refs/heads/")) {
        const branch = decodeURIComponent(url.split("/git/refs/heads/")[1]!);
        pushEvents.push({ kind: "branch_delete", who: branch, at: Date.now() });
        ciBranches.delete(branch);
        return new Response(null, { status: 204 });
      }
      const runs = /\/actions\/runs\?head_sha=([0-9a-f]+)/.exec(url);
      if (runs) {
        const sha = runs[1]!;
        const p = pushedCommits.get(sha);
        if (!p) return json(200, { total_count: 0, workflow_runs: [] });
        return json(200, {
          total_count: 1,
          workflow_runs: [{ id: p.id, name: "CI", workflow_id: 7, event: "push", head_sha: sha, created_at: new Date().toISOString(), html_url: `https://github.com/example-org/customer-app/actions/runs/${p.id}`, status: "completed", conclusion: "success" }],
        });
      }
      if (/\/actions\/workflows\/\d+\/runs/.test(url) || /\/actions\/runs\?branch=/.test(url)) {
        return json(200, { total_count: 0, workflow_runs: [] });
      }
      return json(200, {});
    };

    const built = await buildApp({
      db,
      master: { version: 1, key: randomBytes(32) },
      secureCookies: false,
      tickOnWake: false,
      limits: { quickBatchMs: 0 },
      workspaceRoot: "/ws",
      fetch: fakeFetch,
      logger: { level: "warn", stream: logStream },
      githubPushWindowMs: PUSH_WINDOW_MS,
      ciTiming: { pollMs: 10, graceMs: 5_000, ceilingMs: 30_000, retryMs: 5 },
    });
    cleanups.push(() => built.app.close());

    const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
    const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
    const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) =>
      built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });

    const { company } = (await req("POST", "/api/companies", { name: "Batch Co" })).json() as { company: { id: string } };
    const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
    const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
    await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example-org/customer-app.git", verifyCommand: "pnpm test" });
    const { secret } = (await req("POST", "/api/secrets", { name: "GitHub", kind: "generic", value: "made-up-owner-token" })).json();
    await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    const { secret: ciSecret } = (await req("POST", "/api/secrets", { name: "GitHub CI", kind: "generic", value: "made-up-ci-token" })).json();
    await req("POST", `/api/secrets/${ciSecret.id}/grants`, { companyId: company.id, envName: "GIT_CI_TOKEN" });
    // BOS-4370: the project's own GitHub CI setting is the only input (a new project does not wait on GitHub).
    expect((await req("PATCH", `/api/projects/${project.id}`, { githubCi: "every_merge" })).statusCode).toBe(200);

    const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    const ticketNames = new Map<string, string>();
    built.runners.connect(
      reg.runnerId,
      (c: RunnerCommand) => {
        const requestId = (c as { requestId: string }).requestId;
        const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId, ok: true, data }));
        if (c.type === "workspace.diff") reply(DIFF);
        if (c.type === "workspace.carried") reply({ carried: [] });
        if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
        if (c.type === "workspace.merge") {
          const x = c as unknown as { ticketId: string; phase?: string; tree?: string; commit?: string; base?: string; expectBase?: string };
          const who = ticketNames.get(x.ticketId) ?? x.ticketId;
          if (x.phase === "prepare") {
            const on = x.base ?? mainSha;
            if (!commits.has(on) || !onMain(on)) reply({ status: "main_moved" });
            else {
              const has = [...new Set([...hasOf(on), who])];
              const commit = hex(seq++);
              commits.set(commit, { base: on, has });
              reply({ status: "prepared", commit, tree: treeOf(has), targetSha: on, branchSha: DIFF.head });
            }
          } else if (x.phase === "publish") {
            pushEvents.push({ kind: "ci_push", who, at: Date.now() });
            const branch = `bossman-ci/${x.ticketId}`;
            ciBranches.set(branch, x.commit!);
            if (!pushedCommits.has(x.commit!)) pushedCommits.set(x.commit!, { id: nextRunId++ });
            reply({ status: "published", branch, commit: x.commit, hasWorkflows: true });
          } else if (x.phase === "unpublish") {
            pushEvents.push({ kind: "branch_delete", who, at: Date.now() });
            ciBranches.delete(`bossman-ci/${x.ticketId}`);
            reply({ status: "unpublished", branch: `bossman-ci/${x.ticketId}` });
          } else {
            // finish -> push to main
            if (x.expectBase && mainSha !== x.expectBase) {
              reply({ status: "main_moved" });
              return true;
            }
            const has = [...new Set([...hasOf(mainSha), who])];
            if (treeOf(has) !== x.tree) {
              reply({ status: "main_moved" });
              return true;
            }
            const same = commits.get(x.commit!)?.base === mainSha;
            const pushed = same ? x.commit! : hex(seq++);
            if (!same) commits.set(pushed, { base: mainSha, has });
            pushEvents.push({ kind: "main_push", who, at: Date.now() });
            mainSha = pushed;
            reply({ status: "merged", commit: pushed });
          }
        }
        return true;
      },
      ["carried-check", "check-jobs", "merge-base", "merge-pin", "ci-publish"],
    );

    await db.insert(settings).values({ key: "check_slots", value: 5 });
    await db.insert(settings).values({ key: "merge_train_unproven_cap", value: 20 });
    await db.insert(settings).values({ key: "merge_train", value: true });

    // Background check-job passer: hold the first burst until all 5 merge jobs are queued (or 2 s pass) so all 5
    // tickets enter their push phase together even on a heavily loaded CPU, then pass any follow-up jobs right away.
    let stopJobs = false;
    let releasedInitialBurst = false;
    let firstQueuedAt: number | null = null;
    const passQueuedCheckJobs = async () => {
      const queued = await db.select().from(checkJobs).where(eq(checkJobs.state, "queued"));
      if (!releasedInitialBurst && queued.length > 0) {
        if (firstQueuedAt === null) firstQueuedAt = Date.now();
        if (queued.length >= 5 || Date.now() - firstQueuedAt >= 2_000) releasedInitialBurst = true;
      }
      if (!releasedInitialBurst) return;
      for (const j of queued) {
        const now = new Date();
        await db.update(checkJobs).set({ state: "passed", startedAt: now, endedAt: now, exitCode: 0 }).where(eq(checkJobs.id, j.id));
      }
    };
    async function pollCheckJobs() {
      while (!stopJobs) {
        await passQueuedCheckJobs();
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    const jobLoop = pollCheckJobs();
    cleanups.push(async () => {
      stopJobs = true;
      await jobLoop;
    });

    // Create 5 tickets in review and launch all 5 landings at once (a batch of 5 merges).
    const ids: string[] = [];
    for (const label of ["T1", "T2", "T3", "T4", "T5"]) {
      const created = (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Batch ticket ${label}`, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
      await db.update(tickets).set({ branch: `bossman/${created.id}` }).where(eq(tickets.id, created.id));
      ticketNames.set(created.id, label);
      ids.push(created.id);
    }

    // Start all 5 landings simultaneously.
    for (const id of ids) {
      built.review.startLanding(id, "Owner");
    }

    // Wait until all 5 tickets complete and merge cleanly (none dropped or failed).
    await vi.waitFor(
      async () => {
        const rows = await db.select({ id: tickets.id, state: tickets.systemState, mergeCommit: tickets.mergeCommit }).from(tickets);
        const batch = rows.filter((r) => ids.includes(r.id));
        expect(batch).toHaveLength(5);
        expect(batch.every((r) => r.state === "done" && r.mergeCommit !== null)).toBe(true);
      },
      { timeout: 30_000, interval: 25 },
    );

    // Run the CI branch cleanup sweep if any CI branch is still present (its deletes share the same per-repo 4-push window).
    if (ciBranches.size > 0) {
      const swept = await built.review.sweepCiBranches();
      expect(swept.failed).toBe(0);
    }

    // Every ticket pushed to main, plus at least one test-branch push and its cleanup delete.
    const mainPushes = pushEvents.filter((e) => e.kind === "main_push");
    const ciPushes = pushEvents.filter((e) => e.kind === "ci_push");
    const deletes = pushEvents.filter((e) => e.kind === "branch_delete");
    expect(mainPushes).toHaveLength(5);
    expect(ciPushes.length).toBeGreaterThanOrEqual(1);
    expect(deletes.length).toBeGreaterThanOrEqual(ciPushes.length);
    expect(ciBranches.size).toBe(0);

    // At least 7 total pushes happened across the batch (5 main + >=1 CI push + >=1 delete) and NEVER more than 4 in any rolling window!
    const allTimes = pushEvents.map((e) => e.at);
    expect(allTimes.length).toBeGreaterThanOrEqual(7);
    expect(maxInRollingWindow(allTimes, PUSH_WINDOW_MS)).toBeLessThanOrEqual(4);

    // Criterion 3: Fastify's server log recorded both the delay and how long waited pushes waited.
    const pushLimitLogs = logLines.filter((l) => l.includes("github push limit:"));
    expect(pushLimitLogs.length).toBeGreaterThanOrEqual(2);
    expect(pushLimitLogs.some((l) => l.includes("waited") && /\d+ ms/.test(l) && l.includes("example-org/customer-app"))).toBe(true);
    // Secret values must never appear in logs.
    expect(logLines.join("\n")).not.toContain("made-up-owner-token");
    expect(logLines.join("\n")).not.toContain("made-up-ci-token");
  }, 40_000);

  it("releases a reserved hourly slot on abort while waiting in the per-minute queue and avoids head-of-line blocking", async () => {
    const t0 = Date.UTC(2025, 0, 15, 11, 0, 0);
    const clock = fakeClock(t0);
    const logs: string[] = [];
    const limiter = githubWriteLimiter({
      windowMs: HOUR_MS,
      defaultCap: 2,
      pushesPerMinute: 4,
      pushWindowMs: MINUTE_MS,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: (m) => logs.push(m),
    });
    cleanups.push(() => limiter.close());

    // Fill the 4/min repo bucket using GIT_TOKEN main pushes (does not touch GIT_CI_TOKEN's hourly cap=2).
    for (let i = 0; i < 4; i++) {
      await limiter.runPush({ repo: "example-org/example-repo", token: "GIT_TOKEN", kind: "push" }, async () => i);
    }

    // Now GIT_CI_TOKEN sends 2 pushes (uses both hourly slots, both wait in per-minute repo queue) and 1 rerun (waits in hourly queue).
    const ac = new AbortController();
    let push1Ran = false;
    const p1 = limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: "c1", repo: "example-org/example-repo", signal: ac.signal }, async () => {
      push1Ran = true;
      return "p1";
    });
    const p2 = limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: "c1", repo: "example-org/example-repo" }, async () => "p2");
    let rerunRan = false;
    const r1 = limiter.run({ kind: "rerun", token: "GIT_CI_TOKEN", companyId: "c1", repo: "example-org/example-repo" }, async () => {
      rerunRan = true;
      return "rerun-ok";
    });
    await clock.flush();
    expect(rerunRan).toBe(false);

    // Abort p1 at t=12s while waiting in per-minute queue -> must NOT run, must log wait before cancel, and must free its hourly slot so rerun runs immediately!
    await clock.advanceTo(t0 + 12_000);
    ac.abort();
    await expect(p1).rejects.toThrow(/Cancelled while waiting for GitHub push rate limit/);
    expect(push1Ran).toBe(false);
    await clock.flush();
    expect(await r1).toBe("rerun-ok");
    expect(rerunRan).toBe(true);
    expect(logs.some((l) => l.includes("waited 12.0s (12000 ms)") && l.includes("before being cancelled"))).toBe(true);

    // Meanwhile, p2 still waits until t=60s and then sends.
    await clock.advanceTo(t0 + 60_000);
    expect(await p2).toBe("p2");

    // Verify a GIT_TOKEN main push is never blocked behind a GIT_CI_TOKEN write waiting on the 1-hour cap.
    const hourlyWaiting = limiter.run({ kind: "push", token: "GIT_CI_TOKEN", companyId: "c1", repo: "example-org/example-repo" }, async () => "ci-next-hour");
    await clock.flush();
    const mainNow = await limiter.runPush({ repo: "example-org/example-repo", token: "GIT_TOKEN", kind: "push" }, async () => "main-immediate");
    expect(mainNow).toBe("main-immediate");

    await clock.advanceTo(t0 + HOUR_MS + 60_000);
    expect(await hourlyWaiting).toBe("ci-next-hour");
  });

  it("routes GitHub PR merges (gitHostService.merge) and GitHub deploy tag pushes (deploysService) through the per-repo push cap, skipping Gitea", async () => {
    const t0 = Date.UTC(2025, 0, 15, 12, 0, 0);
    const clock = fakeClock(t0);
    const limiter = githubWriteLimiter({
      pushesPerMinute: 4,
      pushWindowMs: MINUTE_MS,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    cleanups.push(() => limiter.close());

    const mergeTimes: number[] = [];
    const fakeFetch: typeof fetch = async () => {
      mergeTimes.push(clock.now());
      return new Response(JSON.stringify({ sha: "deadbeef" }), { status: 200 });
    };
    const hosts = gitHostService({ fetch: fakeFetch, writeLimiter: limiter });

    // Fill 4 pushes for example-org/example-repo.
    for (let i = 0; i < 4; i++) {
      await limiter.runPush({ repo: "example-org/example-repo", token: "GIT_TOKEN" }, async () => i);
    }

    // 5th push via PR merge on GitHub must wait; Gitea PR merge runs immediately.
    const giteaRes = await hosts.merge(GITEA_CFG, "tok", 1, { headSha: null, title: "t", message: "m" });
    expect(giteaRes.merged).toBe(true);
    expect(mergeTimes).toEqual([t0]);

    let ghMerged = false;
    const ghPromise = hosts.merge(GITHUB_CFG, "tok", 2, { headSha: null, title: "t", message: "m" }).then((r) => {
      ghMerged = true;
      return r;
    });
    await clock.flush();
    expect(ghMerged).toBe(false);

    await clock.advanceTo(t0 + MINUTE_MS);
    expect((await ghPromise).merged).toBe(true);
    expect(mergeTimes).toEqual([t0, t0 + MINUTE_MS]);

    // Deploy tag push on GitHub uses runGithubPush.
    const { db, close } = await openPglite();
    cleanups.push(close);
    const [co] = await db.insert(companies).values({ name: "Deploy Co" }).returning();
    const [proj] = await db
      .insert(projects)
      .values({ companyId: co!.id, name: "App", repoUrl: "https://github.com/example-org/deploy-repo.git", gitHost: "github", defaultBranch: "main" })
      .returning();
    const [runner] = await db.insert(runnersTable).values({ companyId: co!.id, tokenHash: "h" }).returning();

    const tagRepos: string[] = [];
    const svc = deploysService(db, {
      runners: {
        isConnected: () => true,
        waitConnected: async () => true,
        can: () => true,
        request: async (_id, build) => {
          const cmd = build("req-tag");
          if (cmd.type === "workspace.resolve") return { commit: "1".repeat(40), onBase: true, branches: ["main"] } as never;
          return { result: "moved", from: null, to: "1".repeat(40) } as never;
        },
      },
      runGithubPush: (repo, fn) => {
        tagRepos.push(repo);
        return limiter.runPush({ repo, token: "GIT_TOKEN", kind: "push" }, fn);
      },
    });
    const target = await svc.createTarget(co!.id, {
      name: "staging",
      kind: "ssh",
      endpoint: "deploy@example.com",
      isProduction: false,
      liveTag: { projectId: proj!.id, name: "staging-live" },
    });
    const { deploy } = await svc.request({ companyId: co!.id, agentId: null }, { target: target.id, ref: "main", notes: "test" });
    await db.update(deploys).set({ status: "running" }).where(eq(deploys.id, deploy.id));
    await svc.report({ companyId: co!.id }, { deployId: deploy.id, outcome: "succeeded", notes: "ok" });
    // Wait for queued tag job to finish.
    await vi.waitFor(() => expect(tagRepos).toEqual(["example-org/deploy-repo"]), { timeout: 5_000, interval: 10 });
    void runner;
  });

  it("buildApp defaults to the real 60-second 4-push window in production (without test hook) and logs delays through Fastify", async () => {
    const g = globalThis as { __bossmanDefaultGithubPushWindowMs?: number };
    const saved = g.__bossmanDefaultGithubPushWindowMs;
    delete g.__bossmanDefaultGithubPushWindowMs;
    cleanups.push(() => {
      g.__bossmanDefaultGithubPushWindowMs = saved;
    });

    const { db, close } = await openPglite();
    cleanups.push(close);
    const logLines: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line.trim()) logLines.push(line);
        }
        cb();
      },
    });
    const fixedNow = Date.now();
    const built = await buildApp({
      db,
      master: { version: 1, key: randomBytes(32) },
      secureCookies: false,
      tickOnWake: false,
      limits: { quickBatchMs: 0 },
      workspaceRoot: "/ws",
      now: () => new Date(fixedNow),
      logger: { level: "warn", stream: logStream },
    });
    cleanups.push(() => built.app.close());

    for (let i = 0; i < 4; i++) {
      await built.githubWrites.runPush({ repo: "example-org/prod-default", token: "GIT_TOKEN" }, async () => i);
    }
    const ac = new AbortController();
    let ran5 = false;
    const p5 = built.githubWrites.runPush({ repo: "example-org/prod-default", token: "GIT_TOKEN", signal: ac.signal }, async () => {
      ran5 = true;
      return "fifth";
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(ran5).toBe(false);
    // Proves buildApp defaulted to the real 60 s window (60000 ms), not the 5 ms test hook.
    expect(
      logLines.some(
        (l) =>
          l.includes("github push limit:") &&
          l.includes("delaying push to example-org/prod-default") &&
          l.includes("for 60.0s (60000 ms)") &&
          l.includes("to stay within 4 pushes/min"),
      ),
    ).toBe(true);
    ac.abort();
    await expect(p5).rejects.toThrow(/Cancelled while waiting for GitHub push rate limit/);
  });

  it("BOS-4469: stamps a push's rolling-window slot on completion so slow or delayed pushes never allow 5 sends inside 60 s", async () => {
    const t0 = Date.UTC(2025, 0, 15, 13, 0, 0);
    const clock = fakeClock(t0);
    const limiter = githubWriteLimiter({
      pushesPerMinute: 4,
      pushWindowMs: MINUTE_MS,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    cleanups.push(() => limiter.close());

    const sentAt: number[] = [];
    // Push 1 starts at t=0s but takes 10s (slow runner / loaded CPU), hitting GitHub at t=10s.
    let resolveSlow!: () => void;
    const slowPush = limiter.runPush({ repo: "example-org/slow-repo", token: "GIT_TOKEN" }, async () => {
      await new Promise<void>((r) => {
        resolveSlow = r;
      });
      sentAt.push(clock.now());
      return "p1";
    });
    await clock.flush();

    // While push 1 is still in flight, pushes 2, 3, 4 run at t=2s, 4s, 6s and complete immediately.
    await clock.advanceTo(t0 + 2_000);
    await limiter.runPush({ repo: "example-org/slow-repo", token: "GIT_TOKEN" }, async () => {
      sentAt.push(clock.now());
      return "p2";
    });
    await clock.advanceTo(t0 + 4_000);
    await limiter.runPush({ repo: "example-org/slow-repo", token: "GIT_TOKEN" }, async () => {
      sentAt.push(clock.now());
      return "p3";
    });
    await clock.advanceTo(t0 + 6_000);
    await limiter.runPush({ repo: "example-org/slow-repo", token: "GIT_TOKEN" }, async () => {
      sentAt.push(clock.now());
      return "p4";
    });

    // Push 5 arrives at t=8s while push 1 is still in flight (1 in-flight + 3 completed = 4).
    let p5Done = false;
    const p5 = limiter
      .runPush({ repo: "example-org/slow-repo", token: "GIT_TOKEN" }, async () => {
        sentAt.push(clock.now());
        return "p5";
      })
      .then((v) => {
        p5Done = true;
        return v;
      });
    await clock.flush();
    expect(p5Done).toBe(false);

    // Push 1 hits GitHub and finishes at t=10s.
    await clock.advanceTo(t0 + 10_000);
    resolveSlow();
    expect(await slowPush).toBe("p1");

    // At t=60s (60s after push 1 started) and t=61.999s (just before push 2's 60s expiry at 62s), push 5 MUST still wait.
    await clock.advanceTo(t0 + 60_000);
    expect(p5Done).toBe(false);
    await clock.advanceTo(t0 + 61_999);
    expect(p5Done).toBe(false);

    // At t=62s (60s after push 2 finished at 2s), push 5 is allowed; rolling window over actual send times stays <= 4.
    await clock.advanceTo(t0 + 62_000);
    expect(await p5).toBe("p5");
    expect(p5Done).toBe(true);
    expect(sentAt).toEqual([t0 + 2_000, t0 + 4_000, t0 + 6_000, t0 + 10_000, t0 + 62_000]);
    expect(maxInRollingWindow(sentAt, MINUTE_MS)).toBeLessThanOrEqual(4);

    // A rejected push still releases its in-flight slot and records completion so it neither leaks a slot nor bypasses the cap.
    let rejectFail!: (err: Error) => void;
    const failing = limiter.runPush({ repo: "example-org/fail-repo", token: "GIT_TOKEN" }, async () => {
      await new Promise<void>((_, rej) => {
        rejectFail = rej;
      });
    });
    await clock.flush();
    for (let i = 0; i < 3; i++) {
      await limiter.runPush({ repo: "example-org/fail-repo", token: "GIT_TOKEN" }, async () => i);
    }
    let afterFailDone = false;
    const afterFail = limiter
      .runPush({ repo: "example-org/fail-repo", token: "GIT_TOKEN" }, async () => {
        afterFailDone = true;
        return "ok";
      });
    await clock.flush();
    expect(afterFailDone).toBe(false);

    await clock.advanceTo(t0 + 65_000);
    rejectFail(new Error("push failed"));
    await expect(failing).rejects.toThrow("push failed");
    expect(afterFailDone).toBe(false);
    // The 3 fast pushes finished at t=62s, so a slot opens at t=122s (62s + 60s), proving no leaked in-flight slot.
    await clock.advanceTo(t0 + 122_000);
    expect(await afterFail).toBe("ok");
    expect(afterFailDone).toBe(true);
  });

  it("static guard: every server git push and CI branch push/delete routes through the per-repository push limiter", () => {
    const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
    const files = walkTs(srcRoot, srcRoot);
    expect(findBypassingGithubPushes(files)).toEqual([]);

    // Prove the guard catches synthetic bypasses.
    const synthetic = findBypassingGithubPushes([
      { rel: "services/rogue.ts", text: `publishCiBranch(limiter, { token: "GIT_CI_TOKEN" }, send, args);` },
      { rel: "services/rogue2.ts", text: `runners.request(id, (requestId) => ({ type: "workspace.push", requestId }));` },
      { rel: "services/rogue3.ts", text: `runners.request(id, (requestId) => ({ type: "workspace.adoptMerge", requestId }));` },
      { rel: "services/rogue4.ts", text: `hub.request(id, (requestId) => ({ type: "workspace.tag", requestId }));` },
    ]);
    expect(synthetic).toHaveLength(4);
  });
});
