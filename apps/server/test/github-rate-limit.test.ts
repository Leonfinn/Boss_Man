// BOS-4319: when GitHub answers a call with a rate-limit refusal, no further call goes to that repository until
// the time GitHub names in its answer (with either token), a refused call is never sent again with the other
// account's token, the CEO is alerted at the first such answer, the Health page shows Boss Man is waiting on
// GitHub and until when, and calls that waited are sent once the time has passed (not dropped).
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions } from "../src/db/schema.js";
import { readCi, rerunFailedJobsWith, rerunRunWith, withActionsToken, type CiPauseGate } from "../src/services/ci-publish.js";
import { actionsRefusalKind, gitHostService, type GitHostConfig } from "../src/services/git-hosts.js";
import { classifyGithubHttpResult } from "../src/services/github-calls.js";
import {
  DEFAULT_RATE_LIMIT_WAIT_MS,
  githubRateLimitService,
  githubRepoFromUrl,
  MAX_RATE_LIMIT_WAIT_MS,
  parseGithubRateLimitUntil,
  parseGitPushRateLimitUntil,
  readActiveGithubRateLimits,
} from "../src/services/github-rate-limit.js";
import { dataHealthService } from "../src/services/data-health.js";
import { SkillError } from "../src/services/skills.js";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

/** Deterministic fake clock + manual sleeper queue for testing rate-limit waits without real wall-clock delays. */
function fakeClock(startIso: string) {
  let ms = Date.parse(startIso);
  const waiters: Array<{ wakeAt: number; resolve: () => void }> = [];
  const now = () => new Date(ms);
  const sleep = (delayMs: number) =>
    new Promise<void>((resolve) => {
      waiters.push({ wakeAt: ms + delayMs, resolve });
    });
  const advanceTo = async (targetIso: string) => {
    ms = Date.parse(targetIso);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.wakeAt <= ms) {
        const w = waiters.splice(i, 1)[0]!;
        w.resolve();
      }
    }
    await flush();
  };
  const pendingCount = () => waiters.length;
  return { now, sleep, advanceTo, pendingCount };
}

async function setupApp(opts: { now?: () => Date; fetch?: typeof fetch } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  cleanup = async () => {
    await built.app.close();
    await close();
  };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "owner", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const mine = (await req("POST", "/api/companies", { name: "Acme" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${mine.company.id}/projects`, { name: "App", repoUrl: "https://github.com/example/app" })).json() as { id: string };
  return { ...built, db, req, companyId: mine.company.id, ceoId: mine.ceo.id, projectId: project.id };
}

describe("BOS-4319: rate-limit header and refusal parsing", () => {
  it("parses retry-after seconds, retry-after HTTP-date, x-ratelimit-reset, and 60s fallback", () => {
    const now = new Date("2026-12-17T10:00:00.000Z");
    expect(parseGithubRateLimitUntil(new Headers({ "retry-after": "120" }), now).toISOString()).toBe("2026-12-17T10:02:00.000Z");
    expect(parseGithubRateLimitUntil(new Headers({ "retry-after": "Thu, 17 Dec 2026 10:05:00 GMT" }), now).toISOString()).toBe("2026-12-17T10:05:00.000Z");
    const resetEpoch = Math.floor(Date.parse("2026-12-17T10:15:00.000Z") / 1000);
    expect(parseGithubRateLimitUntil(new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpoch) }), now).toISOString()).toBe("2026-12-17T10:15:00.000Z");
    // retry-after takes precedence over x-ratelimit-reset when both are present.
    expect(parseGithubRateLimitUntil(new Headers({ "retry-after": "90", "x-ratelimit-reset": String(resetEpoch) }), now).toISOString()).toBe("2026-12-17T10:01:30.000Z");
    // Missing or past headers fall back to 60 seconds.
    expect(parseGithubRateLimitUntil(new Headers(), now).getTime()).toBe(now.getTime() + DEFAULT_RATE_LIMIT_WAIT_MS);
    expect(parseGithubRateLimitUntil(new Headers({ "retry-after": "9999999" }), now).getTime()).toBe(now.getTime() + MAX_RATE_LIMIT_WAIT_MS);
    // HTTP-date retry-after on 403 is recognised by BOS-4245's classifier too.
    expect(classifyGithubHttpResult(403, { headers: new Headers({ "retry-after": "Thu, 17 Dec 2026 10:05:00 GMT" }) })).toBe("rate_limited");
    // Git push stderr duration parsing.
    expect(parseGitPushRateLimitUntil("remote: HTTP 429 retry after 45 seconds", now).toISOString()).toBe("2026-12-17T10:00:45.000Z");
    expect(parseGitPushRateLimitUntil("remote: HTTP 429 too many requests", now).getTime()).toBe(now.getTime() + DEFAULT_RATE_LIMIT_WAIT_MS);
    // GitHub URL repo parsing across REST, raw, web, and non-repo GraphQL/third-party URLs.
    expect(githubRepoFromUrl("https://api.github.com/repos/example/app/issues")).toBe("example/app");
    expect(githubRepoFromUrl("https://raw.githubusercontent.com/example/app/abc123/SKILL.md")).toBe("example/app");
    expect(githubRepoFromUrl("https://github.com/example/app/tree/main/skill")).toBe("example/app");
    expect(githubRepoFromUrl("https://api.github.com/graphql")).toBeNull();
    expect(githubRepoFromUrl("https://example.com/repos/example/app")).toBeNull();
  });

  it("classifies 429 and 403 rate-limit refusals as rate_limited, distinct from suspended or permission errors", () => {
    expect(actionsRefusalKind(429, "Too Many Requests")).toBe("rate_limited");
    expect(actionsRefusalKind(403, "You have exceeded a secondary rate limit")).toBe("rate_limited");
    expect(actionsRefusalKind(403, "API rate limit exceeded for user ID 42")).toBe("rate_limited");
    expect(actionsRefusalKind(403, "Forbidden", { rateLimited: true })).toBe("rate_limited");
    expect(actionsRefusalKind(401, "Bad credentials")).toBe("stopped");
    expect(actionsRefusalKind(403, "Resource not accessible by personal access token")).toBe("other");
  });
});

describe("BOS-4319 criterion 1 & 4: wait until GitHub's named time with either token, then send waiting calls", () => {
  it("blocks every further call to that repository (with either token) until retry-after / x-ratelimit-reset passes, does not block other repos, and sends waiting calls once time passes", async () => {
    const clock = fakeClock("2026-12-17T10:00:00.000Z");
    const rateLimit = githubRateLimitService({ now: clock.now, sleep: clock.sleep });
    const sent: Array<{ at: string; url: string; auth: string | null }> = [];
    let rateLimitNext = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get("authorization");
      sent.push({ at: clock.now().toISOString(), url, auth });
      if (rateLimitNext && url.includes("/repos/example/app/")) {
        rateLimitNext = false;
        return jsonRes({ message: "You have exceeded a secondary rate limit" }, 429, { "retry-after": "120" });
      }
      if (url.includes("/actions/runs?branch=")) {
        return jsonRes({ workflow_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "success", head_sha: "abc", html_url: "https://example.com/1", created_at: "2026-12-17T10:00:00Z" }] }, 200);
      }
      if (url.includes("/actions/runs/55/rerun")) {
        return new Response(null, { status: 201 });
      }
      return jsonRes({ commit: { sha: "deadbeef" } }, 200);
    };

    const hosts = gitHostService({ fetch: mockFetch, rateLimit, now: clock.now });
    const cfgMain: GitHostConfig = { kind: "github", apiBase: "https://api.github.com", owner: "example", repo: "app", companyId: "co-1", tokenName: "GIT_TOKEN" };
    const cfgCi: GitHostConfig = { ...cfgMain, tokenName: "GIT_CI_TOKEN" };
    const cfgOther: GitHostConfig = { kind: "github", apiBase: "https://api.github.com", owner: "example", repo: "other", companyId: "co-1", tokenName: "GIT_TOKEN" };

    // Call 1 (GIT_CI_TOKEN) hits GitHub and gets 429 with Retry-After: 120 (until 10:02:00Z).
    const first = await hosts.rerunRunAnswer(cfgCi, "ci-secret", 55);
    expect(first.ok).toBe(false);
    expect(!first.ok && first.rateLimited).toBe(true);
    expect(sent).toHaveLength(1);

    // At 10:00:30Z, calls to example/app with EITHER token (GIT_TOKEN and GIT_CI_TOKEN) must wait — nothing hits GitHub.
    await clock.advanceTo("2026-12-17T10:00:30.000Z");
    const waitingMainCall = hosts.workflowRuns(cfgMain, "main-secret", "main");
    const waitingCiCall = hosts.rerunRunAnswer(cfgCi, "ci-secret", 55);
    await flush();
    expect(sent).toHaveLength(1);
    expect(clock.pendingCount()).toBe(2);

    // A call to a DIFFERENT repository (example/other) is NOT blocked by example/app's rate limit.
    const otherSha = await hosts.branchHead(cfgOther, "main-secret", "main");
    expect(otherSha).toBe("deadbeef");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.url).toContain("/repos/example/other/");

    // At 10:01:59Z (1 second before reset), still NO further call to example/app.
    await clock.advanceTo("2026-12-17T10:01:59.000Z");
    expect(sent).toHaveLength(2);

    // At 10:02:00Z (the exact time GitHub named), BOTH waiting calls proceed and succeed — neither is dropped.
    await clock.advanceTo("2026-12-17T10:02:00.000Z");
    const [runs, rerun] = await Promise.all([waitingMainCall, waitingCiCall]);
    expect(runs).toHaveLength(1);
    expect(rerun).toEqual({ ok: true });
    expect(sent).toHaveLength(4);
    expect(sent[2]).toMatchObject({ at: "2026-12-17T10:02:00.000Z", auth: "Bearer main-secret" });
    expect(sent[3]).toMatchObject({ at: "2026-12-17T10:02:00.000Z", auth: "Bearer ci-secret" });
  });

  it("honours 403 x-ratelimit-remaining: 0 with x-ratelimit-reset, and readCi waits and succeeds instead of failing as refused", async () => {
    const clock = fakeClock("2026-12-17T10:00:00.000Z");
    const rateLimit = githubRateLimitService({ now: clock.now, sleep: clock.sleep });
    const resetEpoch = Math.floor(Date.parse("2026-12-17T10:05:00.000Z") / 1000);
    const callTimes: string[] = [];

    const mockFetch: typeof fetch = async () => {
      callTimes.push(clock.now().toISOString());
      if (callTimes.length === 1) {
        return jsonRes({ message: "API rate limit exceeded" }, 403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetEpoch),
        });
      }
      return jsonRes({ workflow_runs: [{ id: 10, name: "CI", status: "completed", conclusion: "success", head_sha: "abc123", html_url: "https://example.com/10", created_at: "2026-12-17T10:00:00Z" }] }, 200);
    };

    const hosts = gitHostService({ fetch: mockFetch, rateLimit, now: clock.now });
    const cfg: GitHostConfig = { kind: "github", apiBase: "https://api.github.com", owner: "example", repo: "app", companyId: "co-1", tokenName: "GIT_TOKEN" };

    const pending = readCi(hosts, { cfg, token: "main-secret" }, "abc123", { stopped: false }, { retryMs: 1 });
    await flush();
    // First call got 403 rate limit; retry is now waiting until 10:05:00Z.
    expect(callTimes).toEqual(["2026-12-17T10:00:00.000Z"]);
    expect(clock.pendingCount()).toBe(1);

    await clock.advanceTo("2026-12-17T10:04:59.000Z");
    expect(callTimes).toEqual(["2026-12-17T10:00:00.000Z"]);

    await clock.advanceTo("2026-12-17T10:05:00.000Z");
    const status = await pending;
    expect("state" in status && status.state).toBe("passed");
    expect(callTimes).toEqual(["2026-12-17T10:00:00.000Z", "2026-12-17T10:05:00.000Z"]);
  });
});

describe("BOS-4319 criterion 2: a rate-limited call is never sent again with the other account's token", () => {
  it.each([
    ["429 with Retry-After", 429, { message: "Too Many Requests" }, { "retry-after": "60" }],
    ["403 primary rate limit", 403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1797502200" }],
    ["403 secondary rate limit", 403, { message: "You have exceeded a secondary rate limit" }, {}],
  ])("%s on GIT_CI_TOKEN never falls back to GIT_TOKEN (rerunFailedJobsWith, rerunRunWith, cancelRuns) and never trips suspension pause", async (_label, status, body, headers) => {
    const tokensSeen: string[] = [];
    const pauseMarks: unknown[] = [];
    const pause: CiPauseGate = {
      active: async () => null,
      mark: async (r) => void pauseMarks.push(r),
    };
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get("authorization") ?? "none";
      tokensSeen.push(auth);
      if (url.includes("/actions/runs?head_sha=")) {
        return jsonRes({ workflow_runs: [{ id: 88, head_sha: "abc", status: "in_progress" }] }, 200);
      }
      return jsonRes(body, status, headers);
    };

    const hosts = gitHostService({ fetch: mockFetch });
    const cfg: GitHostConfig = { kind: "github", apiBase: "https://api.github.com", owner: "example", repo: "app", companyId: "co-1" };
    const target = { cfg, token: "owner-main-token", actionsToken: "second-ci-token", pause };

    const r1 = await rerunFailedJobsWith(hosts, target, 42);
    expect(r1.ok).toBe(false);
    expect(!r1.ok && r1.rateLimited).toBe(true);
    expect(tokensSeen).toEqual(["Bearer second-ci-token"]);

    tokensSeen.length = 0;
    const r2 = await rerunRunWith(hosts, target, 42);
    expect(r2.ok).toBe(false);
    expect(!r2.ok && r2.rateLimited).toBe(true);
    expect(tokensSeen).toEqual(["Bearer second-ci-token"]);

    tokensSeen.length = 0;
    const r3 = await withActionsToken(
      target,
      (token, tokenName) => hosts.cancelRuns({ ...cfg, tokenName }, token, "abc"),
      (r) => r.still === 0,
      (r) => (r.status !== undefined || r.rateLimited ? { status: r.status, said: r.said ?? r.refused ?? "", ...(r.rateLimited ? { rateLimited: true } : {}) } : null),
    );
    expect(r3.paused).toBeUndefined();
    expect(r3.got?.rateLimited).toBe(true);
    // Only the second account's token was used (GET runs + POST cancel); owner-main-token was NEVER sent.
    expect(tokensSeen).toEqual(["Bearer second-ci-token", "Bearer second-ci-token"]);
    expect(tokensSeen).not.toContain("Bearer owner-main-token");
    expect(pauseMarks).toEqual([]);
  });

  it("403 rate limit on jobAnnotations, failures, and checks never falls back to anonymousGet or a second call", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return jsonRes({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0" });
    };
    const hosts = gitHostService({ fetch: mockFetch });
    const cfg: GitHostConfig = { kind: "github", apiBase: "https://api.github.com", owner: "example", repo: "app", companyId: "co-1" };

    expect(await hosts.jobAnnotations(cfg, "main-token", 7)).toEqual([]);
    expect(calls).toHaveLength(1);

    calls.length = 0;
    await hosts.failures(cfg, "main-token", [{ id: 7, name: "test", url: "https://example.com/7" }]);
    expect(calls).toHaveLength(1);

    calls.length = 0;
    await expect(hosts.checks(cfg, "main-token", "abc")).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe("BOS-4319 criterion 3: CEO alerted at first refusal, and Health page reports the wait and until when", () => {
  it("raises one CEO card at the very first rate-limit refusal (never leaking token values), exposes the wait on /api/data-health, persists across restarts, and clears after the reset time", async () => {
    const clock = fakeClock("2026-12-17T10:00:00.000Z");
    const fakeTok = ["ghp", "TestOnlyTokenValue1234567890abcdef12"].join("_");
    const ctx = await setupApp({ now: clock.now });

    // Record the FIRST rate-limit refusal through the app's githubRateLimit service.
    const until = new Date("2026-12-17T10:12:00.000Z");
    await ctx.githubRateLimit.record({
      repo: "example/app",
      companyId: ctx.companyId,
      projectId: ctx.projectId,
      tokenName: "GIT_CI_TOKEN",
      until,
      status: 429,
      said: `You have exceeded a secondary rate limit (token ${fakeTok})`,
    });

    // 1. CEO is alerted immediately at the first refusal.
    const cards = await ctx.db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, ctx.companyId), sql`${decisions.context}->'ladder'->>'kind' = 'github_rate_limited'`));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.tier).toBe("ceo");
    expect(cards[0]!.question).toContain("example/app");
    expect(cards[0]!.question).toContain("GIT_CI_TOKEN");
    expect(cards[0]!.question).toContain("2026-12-17 10:12 UTC");
    expect(cards[0]!.question).not.toContain(fakeTok);

    // A second refusal while the first alert is still open raises NO duplicate CEO card.
    await ctx.githubRateLimit.record({
      repo: "example/app",
      companyId: ctx.companyId,
      projectId: ctx.projectId,
      tokenName: "GIT_TOKEN",
      until: new Date("2026-12-17T10:15:00.000Z"),
      status: 403,
      said: "API rate limit exceeded",
    });
    const cardsAfterSecond = await ctx.db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, ctx.companyId), sql`${decisions.context}->'ladder'->>'kind' = 'github_rate_limited'`));
    expect(cardsAfterSecond).toHaveLength(1);

    // 2. /api/data-health (backing the Server Health page) reports Boss Man is waiting on GitHub and until when (extended to 10:15).
    const healthRes = await ctx.req("GET", "/api/data-health");
    expect(healthRes.statusCode).toBe(200);
    const health = healthRes.json() as { githubRateLimits: Array<{ repo: string; until: string; tokenName: string; status: number }> };
    expect(health.githubRateLimits).toEqual([
      { repo: "example/app", until: "2026-12-17T10:15:00.000Z", tokenName: "GIT_TOKEN", status: 403 },
    ]);

    // 3. A fresh service instance (simulating a server restart / blue-green swap) still sees the active wait from DB.
    const restarted = githubRateLimitService({ db: ctx.db, now: clock.now, sleep: clock.sleep });
    const persisted = await restarted.active("example/app");
    expect(persisted?.until).toBe("2026-12-17T10:15:00.000Z");
    expect(await readActiveGithubRateLimits(ctx.db, clock.now())).toHaveLength(1);

    // 4. Once 10:15:00Z passes, Health no longer reports an active wait.
    await clock.advanceTo("2026-12-17T10:15:00.000Z");
    const healthAfter = (await ctx.req("GET", "/api/data-health")).json() as { githubRateLimits: unknown[] };
    expect(healthAfter.githubRateLimits).toEqual([]);
    const directHealth = await dataHealthService(ctx.db, { now: clock.now }).read();
    expect(directHealth.githubRateLimits).toEqual([]);
  });

  it("shares the per-repository wait between gitHosts and githubWatch so neither calls GitHub before the named time", async () => {
    const clock = fakeClock("2026-12-17T10:00:00.000Z");
    const fetchUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchUrls.push(url);
      return jsonRes([], 200);
    };
    const ctx = await setupApp({ now: clock.now, fetch: mockFetch });
    const watchVal = ["ghp", "watchTestValue1234567890abcdef123456"].join("_");
    const secRes = await ctx.req("POST", "/api/secrets", { name: "Watch token", kind: "generic", value: watchVal, acceptUnusualFormat: true });
    expect(secRes.statusCode).toBe(201);
    const { secret } = secRes.json() as { secret: { id: string } };
    const grantRes = await ctx.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: ctx.companyId, envName: "GITHUB_WATCH_TOKEN" });
    expect(grantRes.statusCode).toBe(201);
    await ctx.githubWatch.save(ctx.projectId, ctx.companyId, { enabled: true, repo: "example/app", watchIssues: true, watchDiscussions: false, watchAlerts: false });

    // Record a rate-limit refusal on example/app (e.g. from gitHosts) until 10:10:00Z.
    await ctx.githubRateLimit.record({
      repo: "example/app",
      companyId: ctx.companyId,
      projectId: ctx.projectId,
      tokenName: "GIT_CI_TOKEN",
      until: new Date("2026-12-17T10:10:00.000Z"),
      status: 429,
      said: "Too Many Requests",
    });

    // githubWatch must NOT hit GitHub before 10:10:00Z; it backs off until 10:10:00Z instead.
    await ctx.githubWatch.runOne(ctx.projectId, { force: true });
    expect(fetchUrls).toHaveLength(0);
    const w = await ctx.githubWatch.get(ctx.projectId);
    expect(w?.status).toBe("backoff");
    expect(w?.backoffUntil?.toISOString()).toBe("2026-12-17T10:10:00.000Z");

    // Once 10:10:00Z passes, githubWatch calls GitHub and succeeds.
    await clock.advanceTo("2026-12-17T10:10:00.000Z");
    await ctx.githubWatch.runOne(ctx.projectId, { force: true });
    expect(fetchUrls.length).toBeGreaterThan(0);
    const wAfter = await ctx.githubWatch.get(ctx.projectId);
    expect(wAfter?.status).toBe("ok");
  });

  it("githubWatch.issueReply honours the repo wait and records rate-limit refusals on GraphQL Discussion calls", async () => {
    const clock = fakeClock("2026-12-17T10:00:00.000Z");
    const fetchUrls: string[] = [];
    let rateLimitGraphql = false;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchUrls.push(url);
      if (rateLimitGraphql) {
        return jsonRes({ message: "You have exceeded a secondary rate limit" }, 429, { "retry-after": "180" });
      }
      return jsonRes({ data: { node: { id: "D_kwDOExample1", repository: { nameWithOwner: "example/app" } }, addDiscussionComment: { comment: { id: "DC_1" } } } }, 200);
    };
    const ctx = await setupApp({ now: clock.now, fetch: mockFetch });
    const watchVal = ["ghp", "watchGqlValue1234567890abcdef123456"].join("_");
    const secRes = await ctx.req("POST", "/api/secrets", { name: "Watch token", kind: "generic", value: watchVal, acceptUnusualFormat: true });
    expect(secRes.statusCode).toBe(201);
    const { secret } = secRes.json() as { secret: { id: string } };
    expect((await ctx.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: ctx.companyId, envName: "GITHUB_WATCH_TOKEN" })).statusCode).toBe(201);
    await ctx.githubWatch.save(ctx.projectId, ctx.companyId, { enabled: true, repo: "example/app", watchIssues: false, watchDiscussions: true, watchAlerts: false });

    const note = await ctx.feedback.createExternalNote(ctx.companyId, {
      title: "GitHub discussion #7: Question",
      text: "Discussion #7 by alice\nhttps://github.com/example/app/discussions/7\n\nHello",
      externalId: "github:example/app:discussion:D_kwDOExample1",
    });
    expect(note).toBeTruthy();

    // Active rate-limit wait on example/app until 10:10:00Z must stop the GraphQL call before it hits GitHub.
    await ctx.githubRateLimit.record({
      repo: "example/app",
      companyId: ctx.companyId,
      projectId: ctx.projectId,
      tokenName: "GIT_CI_TOKEN",
      until: new Date("2026-12-17T10:10:00.000Z"),
      status: 429,
      said: "Too Many Requests",
    });

    const blocked = await ctx.githubWatch.issueReply(ctx.companyId, ctx.ceoId, note!.id, { text: "Thanks for reporting this." });
    expect(blocked.ok).toBe(false);
    expect(blocked.text).toMatch(/rate limit/i);
    expect(fetchUrls).toHaveLength(0);

    // Once 10:10:00Z passes, GraphQL is called; a 429 refusal records a new wait on example/app until 10:13:00Z.
    await clock.advanceTo("2026-12-17T10:10:00.000Z");
    rateLimitGraphql = true;
    const limited = await ctx.githubWatch.issueReply(ctx.companyId, ctx.ceoId, note!.id, { text: "Thanks for reporting this." });
    expect(limited.ok).toBe(false);
    expect(limited.text).toMatch(/rate limit/i);
    expect(fetchUrls).toEqual(["https://api.github.com/graphql"]);
    const active = await ctx.githubRateLimit.active("example/app");
    expect(active?.until).toBe("2026-12-17T10:13:00.000Z");
    expect(active?.tokenName).toBe("GITHUB_WATCH_TOKEN");

    // A follow-up call before 10:13:00Z hits nothing.
    rateLimitGraphql = false;
    const stillBlocked = await ctx.githubWatch.issueReply(ctx.companyId, ctx.ceoId, note!.id, { text: "Thanks for reporting this." });
    expect(stillBlocked.ok).toBe(false);
    expect(fetchUrls).toHaveLength(1);
  });

  it("skillsService honours active per-repo waits without calling GitHub and records rate-limit refusals with a CEO alert", async () => {
    const clock = fakeClock("2026-12-17T10:00:00.000Z");
    const fetchUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchUrls.push(url);
      return jsonRes({ message: "API rate limit exceeded" }, 429, { "retry-after": "180" });
    };
    const ctx = await setupApp({ now: clock.now, fetch: mockFetch });
    const tokVal = ["ghp", "skillsTokValue1234567890abcdef123456"].join("_");
    const secRes = await ctx.req("POST", "/api/secrets", { name: "Git token", kind: "generic", value: tokVal, acceptUnusualFormat: true });
    expect(secRes.statusCode).toBe(201);
    const { secret } = secRes.json() as { secret: { id: string } };
    expect((await ctx.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: ctx.companyId, envName: "GIT_TOKEN" })).statusCode).toBe(201);

    // 1. Active rate-limit wait on example/app blocks both api.github.com and raw.githubusercontent.com calls without touching GitHub.
    await ctx.githubRateLimit.record({
      repo: "example/app",
      companyId: ctx.companyId,
      projectId: ctx.projectId,
      tokenName: "GIT_CI_TOKEN",
      until: new Date("2026-12-17T10:10:00.000Z"),
      status: 429,
      said: "Too Many Requests",
    });

    await expect(ctx.skills.fromLink(ctx.companyId, "https://github.com/example/app")).rejects.toThrow(SkillError);
    await expect(ctx.skills.fetchBytes("https://raw.githubusercontent.com/example/app/main/SKILL.md", { companyId: ctx.companyId })).rejects.toThrow(SkillError);
    expect(fetchUrls).toHaveLength(0);

    // 2. Once 10:10:00Z passes, skillsService calls GitHub; a 429 refusal records the wait (10:13:00Z) and alerts the CEO.
    await clock.advanceTo("2026-12-17T10:10:00.000Z");
    await expect(ctx.skills.fromLink(ctx.companyId, "https://github.com/example/other")).rejects.toThrow(/rate-limiting/);
    expect(fetchUrls).toEqual(["https://api.github.com/repos/example/other"]);
    const activeOther = await ctx.githubRateLimit.active("example/other");
    expect(activeOther?.until).toBe("2026-12-17T10:13:00.000Z");
    expect(activeOther?.tokenName).toBe("GIT_TOKEN");

    const cards = await ctx.db
      .select()
      .from(decisions)
      .where(
        and(
          eq(decisions.companyId, ctx.companyId),
          sql`${decisions.context}->'ladder'->>'kind' = 'github_rate_limited'`,
          sql`${decisions.context}->'githubRateLimit'->>'repo' = 'example/other'`,
        ),
      );
    expect(cards).toHaveLength(1);
    expect(cards[0]!.tier).toBe("ceo");
    expect(cards[0]!.question).toContain("example/other");
    expect(cards[0]!.question).toContain("2026-12-17 10:13 UTC");

    // 3. A follow-up call to example/other before 10:13:00Z is refused locally without hitting GitHub.
    await expect(ctx.skills.fromLink(ctx.companyId, "https://github.com/example/other")).rejects.toThrow(/rate-limiting/);
    expect(fetchUrls).toHaveLength(1);
  });
});
