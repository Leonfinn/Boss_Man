// BOS-4245: hourly GitHub call counts per token secret name, kind and result; 90-day daily prune with 20 MB ceiling;
// CEO alerts when table exceeds 20 MB or refused calls pass 5 in one hour; CSV/JSON export through merge_line_records.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, githubCallCounts } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { gitHostService, type GitHostConfig } from "../src/services/git-hosts.js";
import { rerunFailedJobsWith, rerunRunWith, withActionsToken } from "../src/services/ci-publish.js";
import {
  classifyGitPushError,
  classifyGithubHttpResult,
  GITHUB_CALL_TABLE_CEILING_BYTES,
  githubCallsService,
  safeTokenName,
} from "../src/services/github-calls.js";

const DAY_MS = 86_400_000;

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    workspaceRoot: "/ws",
  });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const mk = async (name: string) => {
    const co = (await req("POST", "/api/companies", { name })).json() as { company: { id: string }; ceo: { id: string } };
    const p = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: `${name} app` })).json() as { id: string };
    return { ...co, project: p };
  };
  return { ...built, db, close, base, mine: await mk("App Co"), other: await mk("Other Co") };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
async function asCeo(co: { company: { id: string }; ceo: { id: string } }) {
  const token = await issueRunToken(ctx.db, { companyId: co.company.id, agentId: co.ceo.id, runId: randomUUID() });
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
}
const callRecords = async (c: Client, args: Record<string, unknown>) =>
  (await c.callTool({ name: "merge_line_records", arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("BOS-4245: GitHub call counting, pruning, alerts and export", () => {
  it("records each kind of GitHub write and read in the right hourly row with secret names, never storing token values", async () => {
    const mainTok = ["ghp", "TestMainTokenValue", "0001"].join("_");
    const ciTok = ["github", "pat", "TestCiTokenValue", "0002"].join("_");
    const logs: string[] = [];
    let clock = new Date("2026-12-12T10:15:00.000Z");

    const calls = githubCallsService(ctx.db, {
      now: () => clock,
      log: (m) => logs.push(m),
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (url.includes("/actions/runs/42/rerun-failed-jobs") && method === "POST") {
        // First try with CI token succeeds; when tested with main token it also works.
        return auth.includes(ciTok) ? jsonRes({}, 201) : jsonRes({ message: "forbidden" }, 403);
      }
      if (url.includes("/actions/runs/99/rerun") && method === "POST") {
        // Second account lacks permission -> fallback to GIT_TOKEN succeeds.
        return auth.includes(ciTok) ? jsonRes({ message: "Resource not accessible by personal access token" }, 403) : jsonRes({}, 201);
      }
      if (url.includes("/actions/runs/100/rerun") && method === "POST") {
        // BOS-4238: suspended second account pauses and never falls back to GIT_TOKEN.
        return auth.includes(ciTok) ? jsonRes({ message: "Your account is suspended" }, 403) : jsonRes({}, 201);
      }
      if (url.includes("/actions/runs?head_sha=deadbeef")) {
        return jsonRes({ workflow_runs: [{ id: 501, head_sha: "deadbeef", status: "in_progress" }] }, 200);
      }
      if (url.includes("/actions/runs/501/cancel") && method === "POST") {
        return jsonRes({}, 202);
      }
      if (url.includes("/git/refs/heads/bossman-ci/ticket-1") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/pulls?state=open")) {
        return jsonRes([], 200);
      }
      if (url.endsWith("/pulls") && method === "POST") {
        return jsonRes({ number: 7, html_url: "https://github.com/example/repo/pull/7", state: "open" }, 201);
      }
      if (url.includes("/check-runs/77/annotations")) {
        // Fine-grained token gets plain 403 -> anonymousGet succeeds (optional probe: neither is a refusal).
        return auth ? jsonRes({ message: "Resource not accessible" }, 403) : jsonRes([], 200);
      }
      if (url.includes("/actions/runs?head_sha=badtoken")) {
        return jsonRes({ message: "Resource not accessible by personal access token" }, 403);
      }
      if (url.includes("/actions/runs?branch=main")) {
        return jsonRes({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0" });
      }
      return jsonRes({}, 200);
    };

    const hosts = gitHostService({ fetch: mockFetch, onCall: (e) => calls.record(e) });
    const cfg: GitHostConfig = {
      kind: "github",
      apiBase: "https://api.github.com",
      owner: "example",
      repo: "app",
      companyId: ctx.mine.company.id,
      projectId: ctx.mine.project.id,
      tokenName: "GIT_TOKEN",
    };

    // 1. Read (ok + optional probe + real refused + anonymous fallback + rate_limited)
    await hosts.jobAnnotations(cfg, mainTok, 77); // 1 ok (GIT_TOKEN optional probe) + 1 ok (anonymous)
    await hosts.ciStatus(cfg, mainTok, "badtoken").catch(() => undefined); // 1 refused (GIT_TOKEN)
    await hosts.workflowRuns(cfg, mainTok, "main").catch(() => undefined); // 1 rate_limited (GIT_TOKEN)

    // 2. Re-run (GIT_CI_TOKEN ok; GIT_CI_TOKEN permission refused -> GIT_TOKEN ok; GIT_CI_TOKEN suspended -> paused with no GIT_TOKEN call)
    const target = { cfg, token: mainTok, actionsToken: ciTok };
    await rerunFailedJobsWith(hosts, target, 42); // 1 rerun ok (GIT_CI_TOKEN)
    const fallbackRerun = await rerunRunWith(hosts, target, 99); // 1 rerun refused (GIT_CI_TOKEN) + 1 rerun ok (GIT_TOKEN)
    expect(fallbackRerun.ok).toBe(true);
    const pausedRerun = await rerunRunWith(hosts, target, 100); // 1 rerun refused (GIT_CI_TOKEN), paused -> no GIT_TOKEN call
    expect(pausedRerun.ok).toBe(false);
    expect(!pausedRerun.ok && pausedRerun.paused).toBe(true);

    // 3. Cancel (reads runs with GIT_CI_TOKEN, then cancels run 501 with GIT_CI_TOKEN)
    await withActionsToken(
      target,
      (t, tokenName) => hosts.cancelRuns({ ...cfg, tokenName }, t, "deadbeef"),
      (r) => r.still === 0,
      (r) => (r.status !== undefined ? { status: r.status, said: r.said ?? r.refused ?? "" } : null),
    );

    // 4. Branch delete (GIT_TOKEN ok)
    await hosts.deleteCiBranch(cfg, mainTok, "bossman-ci/ticket-1");

    // 5. Push (PR open write + runner push recorded in the same hour and next hour)
    await hosts.open(cfg, mainTok, { head: "feat", base: "main", title: "Test PR", body: "body" }); // 1 read + 1 push (GIT_TOKEN)
    clock = new Date("2026-12-12T10:55:00.000Z"); // still hour 10 -> increments existing row
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok" });
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok" });
    clock = new Date("2026-12-12T11:05:00.000Z"); // next hour -> separate row
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok" });

    // Non-GitHub host (Gitea) must not be counted.
    await hosts.deleteCiBranch({ ...cfg, kind: "gitea" }, mainTok, "bossman-ci/ticket-1");

    // Accidental raw token value passed to record() must be sanitised to "unknown".
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: mainTok, kind: "read", result: "ok" });
    expect(safeTokenName(mainTok)).toBe("unknown");
    expect(safeTokenName(ciTok)).toBe("unknown");
    expect(safeTokenName("GIT_CI_TOKEN")).toBe("GIT_CI_TOKEN");
    expect(safeTokenName(null)).toBe("anonymous");
    expect(classifyGithubHttpResult(429)).toBe("rate_limited");
    expect(classifyGitPushError("remote: HTTP 429 too many requests")).toBe("rate_limited");
    expect(classifyGitPushError("remote: Permission to repo denied (403)")).toBe("refused");

    const rows = await ctx.db.select().from(githubCallCounts).where(eq(githubCallCounts.companyId, ctx.mine.company.id));
    const find = (hourIso: string, tokenName: string, kind: string, result: string) =>
      rows.find((r) => r.hour.toISOString() === hourIso && r.tokenName === tokenName && r.kind === kind && r.result === result)?.count ?? 0;

    // Verify all 5 kinds + all 3 results + secret names + hourly bucketing.
    expect(find("2026-12-12T10:00:00.000Z", "GIT_TOKEN", "read", "ok")).toBe(2); // jobAnnotations optional probe + open() GET /pulls
    expect(find("2026-12-12T10:00:00.000Z", "GIT_TOKEN", "read", "refused")).toBe(1);
    expect(find("2026-12-12T10:00:00.000Z", "anonymous", "read", "ok")).toBe(1);
    expect(find("2026-12-12T10:00:00.000Z", "GIT_TOKEN", "read", "rate_limited")).toBe(1);
    expect(find("2026-12-12T10:00:00.000Z", "GIT_CI_TOKEN", "rerun", "ok")).toBe(1);
    expect(find("2026-12-12T10:00:00.000Z", "GIT_CI_TOKEN", "rerun", "refused")).toBe(2);
    expect(find("2026-12-12T10:00:00.000Z", "GIT_TOKEN", "rerun", "ok")).toBe(1);
    expect(find("2026-12-12T10:00:00.000Z", "GIT_CI_TOKEN", "read", "ok")).toBe(1);
    expect(find("2026-12-12T10:00:00.000Z", "GIT_CI_TOKEN", "cancel", "ok")).toBe(1);
    expect(find("2026-12-12T10:00:00.000Z", "GIT_TOKEN", "branch_delete", "ok")).toBe(1);
    expect(find("2026-12-12T10:00:00.000Z", "GIT_TOKEN", "push", "ok")).toBe(1);
    expect(find("2026-12-12T10:00:00.000Z", "GIT_CI_TOKEN", "push", "ok")).toBe(2);
    expect(find("2026-12-12T11:00:00.000Z", "GIT_CI_TOKEN", "push", "ok")).toBe(1);
    expect(find("2026-12-12T11:00:00.000Z", "unknown", "read", "ok")).toBe(1);

    // Token values must never appear anywhere in the table or logs.
    const serialized = JSON.stringify({ rows, logs });
    expect(serialized).not.toContain(mainTok);
    expect(serialized).not.toContain(ciTok);
    expect(serialized).not.toContain("TestMainTokenValue");
    expect(serialized).not.toContain("TestCiTokenValue");
  });

  it("daily prune removes rows older than 90 days and keeps newer rows", async () => {
    const now = new Date("2026-12-12T12:00:00.000Z");
    const calls = githubCallsService(ctx.db, { now: () => now });

    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_TOKEN", kind: "push", result: "ok", at: new Date(now.getTime() - 95 * DAY_MS) });
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "rerun", result: "ok", at: new Date(now.getTime() - 90 * DAY_MS - 3_600_000) });
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "cancel", result: "ok", at: new Date(now.getTime() - 89 * DAY_MS) });
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_TOKEN", kind: "read", result: "ok", at: now });

    const res = await calls.prune({ now });
    expect(res.deleted).toBe(2);
    expect(res.bytes).toBeGreaterThan(0);

    const left = await ctx.db.select().from(githubCallCounts).where(eq(githubCallCounts.companyId, ctx.mine.company.id));
    expect(left.map((r) => r.kind).sort()).toEqual(["cancel", "read"]);
  });

  it("raises a CEO alert card once only when refused calls pass 5 in one hour or the table exceeds 20 MB", async () => {
    let clock = new Date("2026-12-12T10:10:00.000Z");
    let fakeBytes = 5 * 1024 * 1024; // 5 MB (under ceiling)

    const calls = githubCallsService(ctx.db, {
      alert: (input) => ctx.alerts.raise(input),
      homeCompany: async () => ctx.mine.company.id,
      now: () => clock,
      tableBytes: async () => fakeBytes,
    });

    const cardsOfKind = (kind: string) =>
      ctx.db
        .select()
        .from(decisions)
        .where(and(eq(decisions.companyId, ctx.mine.company.id), sql`${decisions.context}->'ladder'->>'kind' = ${kind}`));

    // 1. Refused calls: 5 in one hour raises nothing; 6th raises 1 CEO card; 7th and 8th do not duplicate it.
    for (let i = 0; i < 5; i++) {
      await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "refused" });
    }
    expect(await cardsOfKind("github_calls_refused")).toHaveLength(0);

    // 6th refused call (different kind, same hour) pushes hourly total to 6 -> raises 1 CEO card.
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "rerun", result: "refused" });
    const refusedCards = await cardsOfKind("github_calls_refused");
    expect(refusedCards).toHaveLength(1);
    expect(refusedCards[0]!.tier).toBe("ceo");
    expect((refusedCards[0]!.context as { ladder?: { topRung?: string } }).ladder?.topRung).toBe("ceo");
    expect(refusedCards[0]!.question).toContain("GIT_CI_TOKEN");

    // 7th and 8th in the same hour -> still only 1 card.
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "cancel", result: "refused" });
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_TOKEN", kind: "read", result: "refused" });
    expect(await cardsOfKind("github_calls_refused")).toHaveLength(1);

    // Next hour while that card is still open -> still only 1 card.
    clock = new Date("2026-12-12T11:10:00.000Z");
    for (let i = 0; i < 6; i++) {
      await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "refused" });
    }
    expect(await cardsOfKind("github_calls_refused")).toHaveLength(1);

    // Even if the CEO answers the card, another refused call in the same hour (hour 10) does not raise a duplicate card.
    await ctx.decisions.answer(refusedCards[0]!.id, "Got it");
    clock = new Date("2026-12-12T10:50:00.000Z");
    await calls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "refused" });
    expect(await cardsOfKind("github_calls_refused")).toHaveLength(1);
    clock = new Date("2026-12-12T11:10:00.000Z");

    // 2. Table size ceiling (20 MB): under ceiling raises nothing; over 20 MB raises 1 CEO card, once only.
    const under = await calls.prune({ now: clock });
    expect(under.alerted).toBe(false);
    expect(await cardsOfKind("github_calls_table_size")).toHaveLength(0);

    fakeBytes = GITHUB_CALL_TABLE_CEILING_BYTES + 1024 * 1024; // 21 MB
    const over1 = await calls.prune({ now: clock });
    expect(over1.alerted).toBe(true);
    const sizeCards = await cardsOfKind("github_calls_table_size");
    expect(sizeCards).toHaveLength(1);
    expect(sizeCards[0]!.tier).toBe("ceo");
    expect((sizeCards[0]!.context as { ladder?: { topRung?: string } }).ladder?.topRung).toBe("ceo");
    expect(sizeCards[0]!.question).toContain("20 MB");

    // Running daily prune again (same day or next day while card is open) must not raise a second card.
    const over2 = await calls.prune({ now: clock });
    expect(over2.alerted).toBe(false);
    const overNextDay = await calls.prune({ now: new Date(clock.getTime() + DAY_MS) });
    expect(overNextDay.alerted).toBe(false);
    expect(await cardsOfKind("github_calls_table_size")).toHaveLength(1);
  });

  it("exports hourly GitHub call counts as CSV and JSON for a date range through merge_line_records, scoped to the caller's company", async () => {
    await ctx.githubCalls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok", at: new Date("2026-12-10T09:10:00Z") });
    await ctx.githubCalls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_CI_TOKEN", kind: "push", result: "ok", at: new Date("2026-12-10T09:40:00Z") });
    await ctx.githubCalls.record({ companyId: ctx.mine.company.id, projectId: ctx.mine.project.id, tokenName: "GIT_TOKEN", kind: "branch_delete", result: "ok", at: new Date("2026-12-11T14:20:00Z") });
    await ctx.githubCalls.record({ companyId: ctx.mine.company.id, projectId: null, tokenName: "GITHUB_WATCH_TOKEN", kind: "read", result: "rate_limited", at: new Date("2026-12-12T08:05:00Z") });
    // Another company's row in the same window must never leak.
    await ctx.githubCalls.record({ companyId: ctx.other.company.id, projectId: ctx.other.project.id, tokenName: "GIT_TOKEN", kind: "cancel", result: "refused", at: new Date("2026-12-11T14:25:00Z") });

    const c = await asCeo(ctx.mine);
    const csvOut = textOf(
      await callRecords(c, {
        what: "github_calls",
        since: "2026-12-10T00:00:00Z",
        until: "2026-12-12T00:00:00Z",
        format: "csv",
      }),
    );
    const lines = csvOut.split("\n");
    expect(lines[0]).toBe("hour,project_id,token_name,kind,result,count");
    expect(lines[1]).toBe(`2026-12-10T09:00:00.000Z,${ctx.mine.project.id},GIT_CI_TOKEN,push,ok,2`);
    expect(lines[2]).toBe(`2026-12-11T14:00:00.000Z,${ctx.mine.project.id},GIT_TOKEN,branch_delete,ok,1`);
    expect(lines[3]).toBe("# 2 rows.");
    expect(csvOut).not.toContain(ctx.other.project.id);
    expect(csvOut).not.toContain("GITHUB_WATCH_TOKEN"); // outside `until`

    // JSON export with pagination limit
    const jsonCut = JSON.parse(
      textOf(await callRecords(c, { what: "github_calls", since: "2026-12-10T00:00:00Z", limit: 2 })),
    ) as { note: string; rows: Array<Record<string, unknown>> };
    expect(jsonCut.rows).toHaveLength(2);
    expect(jsonCut.note).toContain("Cut at 2 rows; carry on with since=2026-12-11T14:00:00.000Z.");

    // Full JSON export includes company-wide call (project_id: null)
    const jsonAll = JSON.parse(
      textOf(await callRecords(c, { what: "github_calls", since: "2026-12-10T00:00:00Z" })),
    ) as { rows: Array<Record<string, unknown>> };
    expect(jsonAll.rows).toHaveLength(3);
    expect(jsonAll.rows[2]).toEqual({
      hour: "2026-12-12T08:00:00.000Z",
      project_id: null,
      token_name: "GITHUB_WATCH_TOKEN",
      kind: "read",
      result: "rate_limited",
      count: 1,
    });
    await c.close();
  });

  it("does not count expected optional Checks-API probes or 404 lookup reads as refused or raise a CEO card, while 401 and suspended-account 403 still count as refused", async () => {
    const clock = new Date("2026-12-12T14:15:00.000Z");
    const calls = githubCallsService(ctx.db, {
      alert: (input) => ctx.alerts.raise(input),
      homeCompany: async () => ctx.mine.company.id,
      now: () => clock,
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/check-runs/7/annotations")) {
        return jsonRes({ message: "Resource not accessible by personal access token" }, 403);
      }
      if (url.includes("/check-runs/8/annotations")) {
        return jsonRes({ message: "Your account is suspended" }, 403);
      }
      if (url.includes("/check-runs/9/annotations")) {
        return jsonRes({ message: "Bad credentials" }, 401);
      }
      if (url.includes("/actions/workflows/ci.yml/runs") || url.includes("/actions/jobs/7/logs") || url.includes("/actions/runs?head_sha=missing")) {
        return jsonRes({ message: "Not Found" }, 404);
      }
      if (url.includes("/actions/jobs/8/logs")) {
        return jsonRes({ message: "Resource not accessible by personal access token" }, 403);
      }
      return jsonRes({}, 200);
    };

    const hosts = gitHostService({ fetch: mockFetch, onCall: (e) => calls.record(e) });
    const cfg: GitHostConfig = {
      kind: "github",
      apiBase: "https://api.github.com",
      owner: "example",
      repo: "app",
      companyId: ctx.mine.company.id,
      projectId: ctx.mine.project.id,
      tokenName: "GIT_TOKEN",
    };

    // More than 5 expected optional probes + 404 lookup reads in one hour must not raise a refused-calls CEO card.
    await hosts.runsOfWorkflow(cfg, "tok", "ci.yml", "main").catch(() => undefined); // 404
    await hosts.jobAnnotations(cfg, "tok", 7); // 403 (GIT_TOKEN) + 403 (anonymous)
    await hosts.jobAnnotations(cfg, "tok", 7); // 403 (GIT_TOKEN) + 403 (anonymous)
    await hosts.jobLog(cfg, "tok", 7).catch(() => undefined); // 404
    await hosts.ciStatus(cfg, "tok", "missing").catch(() => undefined); // 404
    await hosts.cancelRuns(cfg, "tok", "missing").catch(() => undefined); // 404

    const refusedBefore = await ctx.db
      .select()
      .from(githubCallCounts)
      .where(and(eq(githubCallCounts.companyId, ctx.mine.company.id), eq(githubCallCounts.result, "refused")));
    expect(refusedBefore).toEqual([]);

    const cardsBefore = await ctx.db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, ctx.mine.company.id), sql`${decisions.context}->'ladder'->>'kind' = 'github_calls_refused'`));
    expect(cardsBefore).toHaveLength(0);

    // Real auth/suspension refusals on optional probes and non-optional reads still count as refused.
    await hosts.jobAnnotations(cfg, "tok", 8); // 403 suspended (refused) + anonymous 403 suspended (refused)
    await hosts.jobAnnotations(cfg, "tok", 9); // 401 bad credentials (refused) + anonymous 401 (refused)
    await hosts.jobLog(cfg, "tok", 8).catch(() => undefined); // non-optional 403 (refused)
    expect(classifyGithubHttpResult(403, { optionalProbe: true, headers: new Headers({ "x-ratelimit-remaining": "0" }) })).toBe("rate_limited");
    expect(classifyGithubHttpResult(403, { optionalProbe: true, message: "Your account is suspended" })).toBe("refused");
    expect(classifyGithubHttpResult(401, { optionalProbe: true, message: "Bad credentials" })).toBe("refused");
    expect(classifyGithubHttpResult(403, { optionalProbe: true, message: "Resource not accessible by personal access token" })).toBe("ok");

    const refusedAfter = await ctx.db
      .select()
      .from(githubCallCounts)
      .where(and(eq(githubCallCounts.companyId, ctx.mine.company.id), eq(githubCallCounts.result, "refused")));
    const totalRefused = refusedAfter.reduce((s, r) => s + r.count, 0);
    expect(totalRefused).toBe(5);
  });
});
