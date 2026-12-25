// BOS-1418: the host's build result on a ticket's branch head, for the ticket page (route + review.branchChecks),
// and the tickets tool's "CI on branch head" line, which must stay word for word what it was.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { projects, tickets } from "../src/db/schema.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const SHA = "a1b2c3d4".padEnd(40, "e");
type Kind = "github" | "gitea";
const BASE: Record<Kind, string> = { github: "https://api.example.com", gitea: "https://git.example.com/api/v1" };

/** A fake host: one branch head, and whatever the test queues for the checks call. */
function fakeHost(kind: Kind) {
  // `actions`: GitHub's Actions runs on the commit, read when the Checks API refuses the token (BOS-1630); the same as
  // `checks` unless a test sets it.
  // `copy`: the merge's bossman-ci/<ticket> branch (BOS-3549); absent (404, as the host answers "Branch not found") unless a test gives it a head.
  const state = { checks: { status: 200, body: {} as unknown }, actions: null as { status: number; body: unknown } | null, branch: { status: 200 }, copy: null as { sha: string; checks: unknown } | null, calls: 0, branchReads: [] as string[] };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    const repo = `${BASE[kind]}/repos/leon/site`;
    if (url.startsWith(`${repo}/branches/`)) state.branchReads.push(url.slice(repo.length));
    if (url === `${repo}/branches/feature-x`) return state.branch.status === 200 ? json(200, { commit: kind === "github" ? { sha: SHA } : { id: SHA } }) : json(state.branch.status, { message: "Branch not found" });
    if (url.startsWith(`${repo}/branches/bossman-ci/`)) return state.copy ? json(200, { commit: kind === "github" ? { sha: state.copy.sha } : { id: state.copy.sha } }) : json(404, { message: "Branch not found" });
    if (state.copy && url.startsWith(`${repo}/commits/${state.copy.sha}/`)) return json(200, state.copy.checks);
    if (url.startsWith(`${repo}/commits/${SHA}/`)) {
      state.calls++;
      return json(state.checks.status, state.checks.body);
    }
    if (url === `${repo}/actions/runs?head_sha=${SHA}&per_page=100`) {
      const a = state.actions ?? state.checks;
      return json(a.status, a.body);
    }
    if (state.copy && url === `${repo}/actions/runs?head_sha=${state.copy.sha}&per_page=100`) return json(200, state.copy.checks);
    return json(404, { message: `no fake for ${url}` });
  }) as typeof globalThis.fetch;
  return { fetch, state };
}

async function setup(kind: Kind, opts: { token?: boolean; githubCi?: string } = {}) {
  const host = fakeHost(kind);
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: host.fetch });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  await db.update(projects).set({ repoUrl: "https://example.com/leon/site.git", gitHost: kind, gitApiBase: BASE[kind], githubCi: opts.githubCi ?? "every_merge" }).where(eq(projects.id, project.id));
  if (opts.token !== false) {
    const { secret } = (await req("POST", "/api/secrets", { name: "Git", kind: "generic", value: "example-token-value" })).json();
    await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
  }
  const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Work" })).json() as { id: string };
  await db.update(tickets).set({ systemState: "review", branch: "feature-x" }).where(eq(tickets.id, t.id));
  return { ...built, db, close, host, req, companyId: company.id, ticketId: t.id, project, cookie };
}

const ghRun = (name: string, status: string, conclusion: string | null, n: number) => ({ name, status, conclusion, html_url: `https://example.com/runs/${n}` });
const giteaStatus = (context: string, status: string, n: number) => ({ context, status, target_url: `https://example.com/ci/${n}` });

type Case = { label: string; github: unknown; gitea: unknown; ci: Record<string, unknown> | null; line: string };
const at = SHA.slice(0, 8);
const CASES: Case[] = [
  {
    label: "passed",
    github: { check_runs: [ghRun("build", "completed", "success", 1), ghRun("lint", "completed", "success", 2)] },
    gitea: { statuses: [giteaStatus("build", "success", 1), giteaStatus("lint", "success", 2)] },
    ci: { state: "passed", failing: [], total: 2 },
    line: `CI on branch head ${at}: passed (2 checks).`,
  },
  {
    label: "failed",
    github: { check_runs: [ghRun("build", "completed", "success", 1), ghRun("lint", "completed", "failure", 2)] },
    gitea: { statuses: [giteaStatus("build", "success", 1), giteaStatus("lint", "failure", 2)] },
    ci: { state: "failed", failing: ["lint"], total: 2 },
    line: `CI on branch head ${at}: FAILED (lint).`,
  },
  {
    label: "running",
    github: { check_runs: [ghRun("build", "in_progress", null, 1)] },
    gitea: { statuses: [giteaStatus("build", "pending", 1)] },
    ci: { state: "pending", failing: [], total: 1 },
    line: `CI on branch head ${at}: still running.`,
  },
  {
    label: "no result",
    github: { check_runs: [] },
    gitea: { statuses: [] },
    // The page shows nothing for a host that reported no checks (criterion 2); the tickets tool keeps its line.
    ci: null,
    line: `CI on branch head ${at}: no checks reported (yet).`,
  },
];

describe.each(["github", "gitea"] as const)("build result on %s", (kind) => {
  for (const c of CASES) {
    it(`${c.label}: the page gets the state, the tool keeps its exact line`, async () => {
      const x = (ctx = await setup(kind));
      x.host.state.checks.body = c[kind];
      const res = await x.req("GET", `/api/tickets/${x.ticketId}/ci`);
      expect(res.statusCode).toBe(200);
      if (c.ci === null) expect(res.json()).toEqual({ ci: null });
      else {
        expect(res.json().ci).toMatchObject({ ...c.ci, sha: SHA });
        expect(res.json().ci.url).toMatch(/^https:\/\/example\.com\//);
      }
      expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toBe(c.line);
    });
  }

  it("host error: the page gets null, the tool keeps its refusal line", async () => {
    const x = (ctx = await setup(kind));
    x.host.state.checks = { status: 403, body: { message: "Resource not accessible" } };
    const res = await x.req("GET", `/api/tickets/${x.ticketId}/ci`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ci: null });
    const line = await x.review.branchChecksLine(x.ticketId, x.companyId);
    expect(line).toContain(`CI on branch head: not available (Couldn't read the ${kind === "github" ? "Actions runs" : "checks"} on ${at}: Resource not accessible`);
    expect(line).not.toContain("Actions: Read-only");
    expect(line).not.toContain("Checks:");
  });

  if (kind === "github") {
    it("a token with Actions: Read-only and no Checks gets the line from the Actions runs (BOS-1630)", async () => {
      const x = (ctx = await setup(kind));
      x.host.state.checks = { status: 403, body: { message: "Resource not accessible by personal access token" } };
      x.host.state.actions = { status: 200, body: { workflow_runs: [ghRun("CI", "completed", "success", 1), ghRun("Docs", "completed", "failure", 2)] } };
      expect((await x.req("GET", `/api/tickets/${x.ticketId}/ci`)).json().ci).toMatchObject({ state: "failed", failing: ["Docs"], total: 2, url: "https://example.com/runs/2" });
      expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toBe(`CI on branch head ${at}: FAILED (Docs).`);
    });
  }

  it("a branch the host doesn't know and no merge copy gives null on the page", async () => {
    const x = (ctx = await setup(kind));
    x.host.state.branch = { status: 404 };
    expect((await x.req("GET", `/api/tickets/${x.ticketId}/ci`)).json()).toEqual({ ci: null });
  });

  // BOS-3549: Boss Man never pushes the ticket's branch; the merge reads CI on bossman-ci/<ticket>. The line used to say
  // "CI on branch head: not available (Couldn't read branch feature-x: Branch not found)" while a merge waited on GitHub.
  const COPY_SHA = "c0ffee00".padEnd(40, "d");
  const copyChecks = {
    github: { check_runs: [ghRun("build", "in_progress", null, 1), ghRun("lint", "completed", "success", 2)] },
    gitea: { statuses: [giteaStatus("build", "pending", 1), giteaStatus("lint", "success", 2)] },
  };
  describe("the ticket's own branch is never pushed (BOS-3549)", () => {
    it("reads the merge copy's run, in the line and on the page, and never says 'Branch not found'", async () => {
      const x = (ctx = await setup(kind));
      x.host.state.branch = { status: 404 };
      x.host.state.copy = { sha: COPY_SHA, checks: copyChecks[kind] };
      const line = await x.review.branchChecksLine(x.ticketId, x.companyId);
      expect(line).toBe(`CI on the merge copy bossman-ci/${x.ticketId} ${COPY_SHA.slice(0, 8)}: still running.`);
      expect(line).not.toMatch(/not found|not available/i);
      expect((await x.req("GET", `/api/tickets/${x.ticketId}/ci`)).json().ci).toMatchObject({ state: "pending", sha: COPY_SHA });
    });
    it("a finished copy run reads passed or FAILED with its sha", async () => {
      const x = (ctx = await setup(kind));
      x.host.state.branch = { status: 404 };
      x.host.state.copy = { sha: COPY_SHA, checks: kind === "github" ? { check_runs: [ghRun("lint", "completed", "failure", 2)] } : { statuses: [giteaStatus("lint", "failure", 2)] } };
      expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toBe(`CI on the merge copy bossman-ci/${x.ticketId} ${COPY_SHA.slice(0, 8)}: FAILED (lint).`);
    });
    it("with no merge copy and no merge running, says plainly there is no CI copy yet", async () => {
      const x = (ctx = await setup(kind));
      x.host.state.branch = { status: 404 };
      const line = (await x.review.branchChecksLine(x.ticketId, x.companyId))!;
      expect(line).toContain(`CI on the merge copy bossman-ci/${x.ticketId}: no CI copy yet`);
      expect(line).not.toMatch(/Branch not found|Couldn't read branch|not available/i);
    });
    // BOS-4372: the board, the ticket page and `tickets read` poll this. GitHub answers 404 for the branch each time, and each
    // answer was a read counted as refused on GIT_TOKEN (73 to 113 an hour on 17 Dec). Asked once, then not again for a while.
    it("polled again and again with no ticket branch and no copy, asks GitHub for each branch once", async () => {
      const x = (ctx = await setup(kind));
      x.host.state.branch = { status: 404 };
      for (let i = 0; i < 10; i++) {
        expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toContain("no CI copy yet");
        expect((await x.req("GET", `/api/tickets/${x.ticketId}/ci`)).json()).toEqual({ ci: null });
      }
      expect(x.host.state.branchReads).toEqual(["/branches/feature-x", `/branches/bossman-ci/${x.ticketId}`]);
    });
    it("with a merge running that hasn't pushed its copy yet, says the copy isn't pushed yet", async () => {
      const x = (ctx = await setup(kind));
      x.host.state.branch = { status: 404 };
      vi.spyOn(x.review, "landing").mockResolvedValue({ state: "running", startedAt: new Date().toISOString(), command: null, startedBy: "the owner", phase: "checking" } as never);
      const line = (await x.review.branchChecksLine(x.ticketId, x.companyId))!;
      expect(line).toContain(`CI on the merge copy bossman-ci/${x.ticketId}: not pushed yet`);
      expect(line).not.toMatch(/Branch not found|Couldn't read branch/i);
    });
    it("a pushed ticket branch still wins over the copy (the old line, word for word)", async () => {
      const x = (ctx = await setup(kind));
      x.host.state.checks.body = CASES[0]![kind];
      x.host.state.copy = { sha: COPY_SHA, checks: copyChecks[kind] };
      expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toBe(CASES[0]!.line);
    });
    it("a copy with no checks yet says so, not 'no CI copy'", async () => {
      const x = (ctx = await setup(kind));
      x.host.state.branch = { status: 404 };
      x.host.state.copy = { sha: COPY_SHA, checks: kind === "github" ? { check_runs: [] } : { statuses: [] } };
      expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toBe(`CI on the merge copy bossman-ci/${x.ticketId} ${COPY_SHA.slice(0, 8)}: no checks reported (yet).`);
    });
  });
});

describe("when there is nothing to show", () => {
  it("is null without a git token, without a branch, and once merged", async () => {
    const x = (ctx = await setup("github", { token: false }));
    expect((await x.req("GET", `/api/tickets/${x.ticketId}/ci`)).json()).toEqual({ ci: null });
    expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toBeNull();
  });
  it("is null with no branch, or a merge commit", async () => {
    const x = (ctx = await setup("gitea"));
    x.host.state.checks.body = { statuses: [giteaStatus("build", "success", 1)] };
    await x.db.update(tickets).set({ branch: null }).where(eq(tickets.id, x.ticketId));
    expect(await x.review.branchChecks(x.ticketId, x.companyId)).toBeNull();
    await x.db.update(tickets).set({ branch: "feature-x", mergeCommit: "f".repeat(40) }).where(eq(tickets.id, x.ticketId));
    expect(await x.review.branchChecks(x.ticketId, x.companyId)).toBeNull();
  });
  it("needs the owner's login", async () => {
    const x = (ctx = await setup("github"));
    const res = await x.app.inject({ method: "GET", url: `/api/tickets/${x.ticketId}/ci` });
    expect(res.statusCode).toBe(401);
  });
  it("answers repeat asks from a short cache", async () => {
    const x = (ctx = await setup("github"));
    x.host.state.checks.body = { check_runs: [ghRun("build", "completed", "success", 1)] };
    await x.req("GET", `/api/tickets/${x.ticketId}/ci`);
    await x.req("GET", `/api/tickets/${x.ticketId}/ci`);
    expect(x.host.state.calls).toBe(1);
  });
});

describe("a project that does not use GitHub CI (BOS-4625)", () => {
  for (const githubCi of ["before_release", "off"] as const) {
    it(`${githubCi}: the page, the board lookup and the read line make no GitHub call`, async () => {
      const x = (ctx = await setup("github", { githubCi }));
      x.host.state.checks.body = { check_runs: [ghRun("build", "completed", "success", 1)] };
      const board = (await x.req("GET", `/api/projects/${x.project.id}/board`)).json() as { columns: { tickets: { id: string; build: unknown }[] }[] };
      expect(board.columns.flatMap((c) => c.tickets).find((t) => t.id === x.ticketId)?.build).toBeNull();
      expect((await x.req("GET", `/api/tickets/${x.ticketId}/ci`)).json()).toEqual({ ci: null });
      expect(await x.review.branchChecksOrThrow(x.ticketId)).toBeNull();
      expect(await x.review.branchChecks(x.ticketId, x.companyId)).toBeNull();
      expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toContain("GitHub CI is not used for this project");
      expect(x.host.state.branchReads).toEqual([]);
      expect(x.host.state.calls).toBe(0);
    });
  }

  for (const githubCi of ["before_release", "off"] as const) {
    it(`${githubCi}: an open pull request still reads the pushed ticket branch`, async () => {
      const x = (ctx = await setup("github", { githubCi }));
      x.host.state.checks.body = { check_runs: [ghRun("build", "completed", "success", 1)] };
      await x.db.update(tickets).set({ pullRequestNumber: 12 }).where(eq(tickets.id, x.ticketId));
      const board = (await x.req("GET", `/api/projects/${x.project.id}/board`)).json() as { columns: { tickets: { id: string; build: { state: string } | null }[] }[] };
      expect(board.columns.flatMap((c) => c.tickets).find((t) => t.id === x.ticketId)?.build).toMatchObject({ state: "passed" });
      expect(x.host.state.branchReads).toContain("/branches/feature-x");
      expect((await x.req("GET", `/api/tickets/${x.ticketId}/ci`)).json().ci).toMatchObject({ state: "passed", sha: SHA });
      expect(x.host.state.calls).toBeGreaterThan(0);
    });
  }

  it("review_only: the read line still reads the copy pushed before review (BOS-4370)", async () => {
    const x = (ctx = await setup("github", { githubCi: "review_only" }));
    x.host.state.branch = { status: 404 };
    const sha = "c0ffee00".padEnd(40, "d");
    x.host.state.copy = { sha, checks: { check_runs: [ghRun("lint", "completed", "failure", 2)] } };
    expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toBe(`CI on the merge copy bossman-ci/${x.ticketId} ${sha.slice(0, 8)}: FAILED (lint).`);
  });

  it("review_only: with no copy, says merges send none rather than 'not used'", async () => {
    const x = (ctx = await setup("github", { githubCi: "review_only" }));
    x.host.state.branch = { status: 404 };
    expect(await x.review.branchChecksLine(x.ticketId, x.companyId)).toContain(`CI on the merge copy bossman-ci/${x.ticketId}: none. This project's merges send no copy to GitHub`);
  });

  it("gitea keeps reading even with a stored GitHub CI setting", async () => {
    const x = (ctx = await setup("gitea", { githubCi: "off" }));
    x.host.state.checks.body = { statuses: [giteaStatus("build", "success", 1)] };
    expect((await x.req("GET", `/api/tickets/${x.ticketId}/ci`)).json().ci).toMatchObject({ state: "passed", sha: SHA });
    expect(x.host.state.calls).toBe(1);
  });

  it("every merge still reads the board and the ticket page, and a merged ticket makes no call", async () => {
    const x = (ctx = await setup("github", { githubCi: "every_merge" }));
    x.host.state.checks.body = { check_runs: [ghRun("build", "completed", "success", 1)] };
    const board = (await x.req("GET", `/api/projects/${x.project.id}/board`)).json() as { columns: { tickets: { id: string; build: { state: string } | null }[] }[] };
    expect(board.columns.flatMap((c) => c.tickets).find((t) => t.id === x.ticketId)?.build).toMatchObject({ state: "passed" });
    expect(x.host.state.branchReads).toContain("/branches/feature-x");
    expect(x.host.state.calls).toBe(1);
    expect((await x.req("GET", `/api/tickets/${x.ticketId}/ci`)).json().ci).toMatchObject({ state: "passed", sha: SHA });
    expect(x.host.state.calls).toBe(2);
    await x.db.update(tickets).set({ mergeCommit: "f".repeat(40) }).where(eq(tickets.id, x.ticketId));
    expect(await x.review.branchChecksOrThrow(x.ticketId)).toBeNull();
    expect(x.host.state.calls).toBe(2);
  });
});
