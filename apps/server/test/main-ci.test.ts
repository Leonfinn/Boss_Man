import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, decisions, projects, settings, ticketMessages, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { areaOf, DAILY_INSTALL_STEP, errorLines, knownRedOnly, latestDailyInstall, latestPublishFailure, mainCiFailures, mainCiService, matchesFailureCheck, namedFiles, NEVER_WEAKEN, parseFailureReport, redScope, REPORT_AUTHOR, type OpenFailure } from "../src/services/main-ci.js";
import { GitHostError, stepLogSlice, type CommitComment, type CompareDetail, type WorkflowJob, type WorkflowRun } from "../src/services/git-hosts.js";
import { daysFromToday } from "./helpers/today.js";

const sha = (c: string) => c.repeat(40);
const run = (id: number, conclusion: string | null, head: string, extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id,
  attempt: 1,
  name: "CI",
  event: "push",
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  headSha: head,
  headMessage: "Merge something",
  url: `https://github.com/leon/site/actions/runs/${id}`,
  createdAt: "2026-11-11T03:17:00Z",
  updatedAt: "2026-11-11T03:20:00Z",
  ...extra,
});
const job = (name: string, steps: Array<[string, string]>): WorkflowJob => ({
  id: 900 + name.length,
  name,
  status: "completed",
  conclusion: steps.some(([, c]) => c === "failure") ? "failure" : "success",
  url: `https://github.com/leon/site/actions/jobs/${name}`,
  steps: steps.map(([n, c], i) => ({ number: i + 1, name: n, status: "completed", conclusion: c })),
});

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(opts: { token?: string | undefined; ciToken?: string | undefined; github?: boolean; now?: () => Date } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  await db
    .update(projects)
    .set(opts.github === false ? { repoUrl: "https://git.example.com/leon/site.git", gitHost: "gitea", gitApiBase: "https://git.example.com/api/v1" } : { repoUrl: "https://github.com/leon/site.git", gitHost: "github", gitApiBase: "https://api.github.com" })
    .where(eq(projects.id, project.id));
  const [dev] = await db.insert(agents).values({ companyId: company.id, name: "Dana", role: "worker", agentKind: "claude" }).returning();
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, company.id), eq(agents.role, "ceo")));

  // A fake GitHub: the runs, jobs and logs the test sets.
  const gh = {
    runs: [] as WorkflowRun[],
    jobs: {} as Record<number, WorkflowJob[]>,
    log: "",
    logError: null as Error | null,
    runsError: null as Error | null,
    quiet: [] as WorkflowRun[],
    quietAsked: undefined as number | undefined,
    calls: 0,
    compare: {} as Record<string, CompareDetail>,
    tree: null as string[] | null,
    reruns: [] as Array<{ id: number; token: string }>,
    rerunOk: true as boolean | ((id: number, token: string) => boolean),
    answer: null as null | ((id: number, token: string) => { ok: true } | { ok: false; status?: number; said?: string; why: string } | null),
    jobAnnotations: {} as Record<number, unknown[]>,
    // BOS-4154: the repo's commit comments, oldest first; the failure reports the workflows leave.
    comments: [] as CommitComment[],
    commentsError: null as Error | null,
    commentReads: [] as number[],
    branchHead: null as string | null,
  };
  const gitHosts = {
    // Keyed "from...to"; an unset pair answers like a token without Contents read.
    compareDetail: async (_c: unknown, _t: unknown, from: string, to: string) => {
      const d = gh.compare[`${from}...${to}`];
      if (!d) throw new GitHostError(403, "Resource not accessible by personal access token");
      return d;
    },
    // Pages like GitHub: newest first, `limit` a page.
    workflowRuns: async (_c: unknown, _t: unknown, _b: string, limit = 30, page = 1) => {
      gh.calls++;
      if (gh.runsError) throw gh.runsError;
      return gh.runs.slice((page - 1) * limit, page * limit);
    },
    // BOS-2664: each workflow's own newest runs, whatever the branch-wide pages hold.
    quietWorkflowRuns: async (_c: unknown, _t: unknown, _b: string, perWorkflow?: number) => ((gh.quietAsked = perWorkflow), gh.quiet),
    runJobs: async (_c: unknown, _t: unknown, id: number) => gh.jobs[id] ?? [],
    jobLog: async () => {
      if (gh.logError) throw gh.logError;
      return gh.log;
    },
    commitAnnotations: async () => [],
    jobAnnotations: async (_c: unknown, _t: unknown, jobId: number) => gh.jobAnnotations[jobId] ?? [],
    rerunRun: async (_c: unknown, token: string, id: number) => {
      gh.reruns.push({ id, token });
      return typeof gh.rerunOk === "function" ? gh.rerunOk(id, token) : gh.rerunOk;
    },
    recentCommitComments: async (_c: unknown, _t: unknown, afterId: number) => {
      gh.commentReads.push(afterId);
      if (gh.commentsError) throw gh.commentsError;
      return gh.comments.filter((x) => x.id > afterId);
    },
    // BOS-4238: GitHub's status and words kept; a test sets `gh.answer` to give them, else it answers as the boolean does (no status).
    rerunRunAnswer: async (_c: unknown, token: string, id: number) => {
      gh.reruns.push({ id, token });
      const said = gh.answer?.(id, token);
      if (said) return said;
      const ok = typeof gh.rerunOk === "function" ? gh.rerunOk(id, token) : gh.rerunOk;
      return ok ? { ok: true as const } : { ok: false as const, why: "GitHub refused the re-run" };
    },
    // R40: main's file list; null answers like a failed read.
    treePaths: async () => {
      if (!gh.tree) throw new GitHostError(404, "Not Found");
      return gh.tree;
    },
    branchHead: async () => {
      if (!gh.branchHead) throw new GitHostError(404, "Not Found");
      return gh.branchHead;
    },
  };
  const woken: Array<{ agentId: string; ticketId: string }> = [];
  const service = mainCiService(db, {
    gitHosts: gitHosts as never,
    gitToken: async () => ("token" in opts ? opts.token : "tok"),
    ...(opts.ciToken !== undefined ? { gitCiToken: async () => opts.ciToken } : {}),
    createTicket: (projectId, input) => built.work.createTicket(projectId, input),
    notify: async (agentId, input) => void woken.push({ agentId, ticketId: input.ticketId }),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const failingTickets = async () => (await db.select().from(tickets).where(eq(tickets.projectId, project.id))).filter((t) => t.title.startsWith("Main's CI is failing"));
  const notesOn = async (ticketId: string) => (await db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, ticketId))).map((m) => m.text);
  return { ...built, db, close, req, company, project, dev: dev!, ceo: ceo!, gh, service, woken, failingTickets, notesOn };
}

const failedRun = (c: Awaited<ReturnType<typeof setup>>, id: number, head: string, steps: Array<[string, string]> = [["Run tests", "failure"]]) => {
  c.gh.runs.unshift(run(id, "failure", head));
  c.gh.jobs[id] = [job("test", [["Set up", "success"], ...steps])];
};

describe("errorLines", () => {
  it("keeps the error-looking lines, drops timestamps and redacts secrets", () => {
    // Built at run time so the source holds no token-shaped string for the secrets scan to flag.
    const fakeToken = ["ghp", "_", "abcdefghijklmnopqrstuvwxyz", "0123456789ABCD"].join("");
    const log = ["2026-11-11T03:17:01.1234567Z all good", "2026-11-11T03:17:02.0000000Z FAIL test/a.test.ts > adds", "2026-11-11T03:17:03.0000000Z AssertionError: expected 1 to be 2", `token ${fakeToken} failed`].join("\n");
    const lines = errorLines(log);
    expect(lines).toContain("FAIL test/a.test.ts > adds");
    expect(lines.some((l) => l.includes("all good"))).toBe(false);
    expect(lines.join("\n")).not.toContain(fakeToken);
  });
});

describe("namedFiles (BOS-1688)", () => {
  it("finds the paths and test files a log names, not URLs, node_modules or a bare source name", () => {
    const lines = [
      "FAIL test/a.test.ts > adds",
      "  at run (apps/server/src/services/x.ts:12:3)",
      "see https://github.com/leon/site/blob/main/apps/web/y.ts",
      "  at node_modules/vitest/dist/index.js:1:1",
      "error in index.ts",
      "✗ b.spec.tsx",
    ];
    expect(namedFiles(lines).sort()).toEqual(["apps/server/src/services/x.ts", "b.spec.tsx", "test/a.test.ts"]);
  });
});

describe("redScope (R40, BOS-1685)", () => {
  const tree = ["package.json", "apps/server/test/a.test.ts", "apps/web/test/a.test.ts", "packages/shared/src/x.ts", "scripts/check-quick.sh", ".github/workflows/ci.yml"];
  it("reduces each named file to its area and adds the workflow file", () => {
    expect(areaOf("apps/web/src/page.tsx")).toBe("apps/web/");
    expect(areaOf("scripts/a.sh")).toBe("scripts/");
    expect(areaOf("package.json")).toBe("package.json");
    expect(redScope(["packages/shared/src/x.ts", "scripts/check-quick.sh"], ".github/workflows/ci.yml", tree)).toEqual([".github/workflows/ci.yml", "packages/shared/", "scripts/"]);
  });
  it("covers every area a package-relative name could be", () => {
    expect(redScope(["test/a.test.ts"], null, tree)).toEqual(["apps/server/", "apps/web/"]);
  });
  it("is unknown (null) with no named file, an unreadable tree, or a name that matches nothing", () => {
    expect(redScope([], ".github/workflows/ci.yml", tree)).toBeNull();
    expect(redScope(["test/a.test.ts"], null, null)).toBeNull();
    expect(redScope(["test/gone.test.ts"], null, tree)).toBeNull();
  });
});

describe("knownRedOnly (R40, BOS-1685): the gate takes a branch's GitHub failure as main's only on an exact match", () => {
  const red: OpenFailure = { ticketId: "t1", workflow: "CI", runs: [], job: "check", step: "Run pnpm test", named: ["test/a.test.ts"], scope: ["apps/server/"] };
  it("matches the same job, step and failing test", () => {
    expect(knownRedOnly([{ job: "check", step: "Run pnpm test", files: ["apps/server/test/a.test.ts"] }], [red])).toEqual([red]);
  });
  it("refuses another job", () => {
    expect(knownRedOnly([{ job: "e2e", step: "Run pnpm test", files: ["apps/server/test/a.test.ts"] }], [red])).toBeNull();
  });
  it("refuses another failing step", () => {
    expect(knownRedOnly([{ job: "check", step: "Typecheck", files: ["apps/server/test/a.test.ts"] }], [red])).toBeNull();
  });
  it("refuses a failure that names a test file main's red doesn't", () => {
    expect(knownRedOnly([{ job: "check", step: "Run pnpm test", files: ["apps/server/test/a.test.ts", "apps/server/test/b.test.ts"] }], [red])).toBeNull();
  });
  it("refuses a failure that names no file (nothing to compare)", () => {
    expect(knownRedOnly([{ job: "check", step: "Run pnpm test", files: [] }], [red])).toBeNull();
  });
  it("refuses when one of several failed jobs doesn't match, and when the red's scope is unknown", () => {
    expect(knownRedOnly([{ job: "check", files: ["test/a.test.ts"] }, { job: "lint", files: ["x.test.ts"] }], [red])).toBeNull();
    expect(knownRedOnly([{ job: "check", step: "Run pnpm test", files: ["apps/server/test/a.test.ts"] }], [{ ...red, scope: null }])).toBeNull();
  });
});

describe("the main-CI watcher", () => {
  it("BOS-4148: a red Release rehearsal opens a ticket of its own, and a green real Release run does not say it is green again", async () => {
    ctx = await setup();
    const c = ctx;
    const wf = { path: ".github/workflows/release.yml" };
    // The rehearsal and the real Release are one file; git-hosts names a run "Release rehearsal" from its run-name.
    c.gh.runs = [run(81, "failure", sha("d"), { ...wf, name: "Release rehearsal", event: "push" })];
    c.gh.jobs[81] = [job("release", [["Check every image in every registry (identical digest, signature, SBOM, provenance)", "failure"]])];
    c.gh.log = "publish-images: ghcr.io/o/boss-man-server@sha256:x: the signature is missing or not from this repository's workflow";
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.title).toContain("Release rehearsal / release / ");
    expect(made[0]!.body).toContain("Workflow: Release rehearsal");
    // A later green run of the real Release (a skipped week, say) is another workflow: the rehearsal is still red.
    c.gh.runs.unshift(run(82, "success", sha("e"), { ...wf, name: "Release", event: "schedule" }));
    await c.service.run();
    expect((await c.notesOn(made[0]!.id)).join("\n")).not.toContain("green again");
    // One that found nothing to rehearse ends green with its release job skipped: that proves nothing.
    c.gh.runs.unshift(run(83, "success", sha("f"), { ...wf, name: "Release rehearsal", event: "schedule" }));
    c.gh.jobs[83] = [job("resolve", []), { ...job("release", []), conclusion: "skipped" }];
    await c.service.run();
    expect((await c.notesOn(made[0]!.id)).join("\n")).not.toContain("green again");
    // Its own next green run that did rehearse says so.
    c.gh.runs.unshift(run(84, "success", sha("a"), { ...wf, name: "Release rehearsal", event: "schedule" }));
    c.gh.jobs[84] = [job("resolve", []), job("release", [])];
    await c.service.run();
    expect((await c.notesOn(made[0]!.id)).join("\n")).toContain("green again");
  });

  it("BOS-4148: a red rehearsal goes to the CEO even with a Release Manager, and a cancelled one is not recorded as a cancelled Release", async () => {
    ctx = await setup();
    const c = ctx;
    await c.db.insert(agents).values({ companyId: c.company.id, name: "Brian - Release Manager", role: "worker", agentKind: "claude", template: "release-manager" });
    const wf = { path: ".github/workflows/release.yml", name: "Release rehearsal", event: "push" };
    // The next push cancels a rehearsal still going.
    c.gh.runs = [run(91, "cancelled", sha("d"), wf)];
    await c.service.run();
    expect(await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).toEqual([]);
    c.gh.runs.unshift(run(92, "failure", sha("e"), wf));
    c.gh.jobs[92] = [job("release", [["Sign release.json and the install files", "failure"]])];
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.assigneeAgentId).toBe(c.ceo.id);
  });

  it("BOS-2299: a failed run that follows main's CI (Publish images) opens a ticket", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(41, "failure", sha("d"), { event: "workflow_run", name: "Publish images" })];
    c.gh.jobs[41] = [job("launcher", [["Install cosign", "failure"]])];
    c.gh.log = "curl: (22) The requested URL returned error: 503";
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.body).toContain("Publish images");
  });

  describe("BOS-2795: a failed website republish tells the Release Manager", () => {
    const withRm = async (c: Awaited<ReturnType<typeof setup>>) => {
      const [rm] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Brian - Release Manager", role: "worker", agentKind: "claude", template: "release-manager" }).returning();
      return rm!;
    };
    const installRun = (c: Awaited<ReturnType<typeof setup>>, id: number, jobName: string, conclusion = "failure", name = "Install test") => {
      c.gh.runs.unshift(run(id, conclusion === "success" ? "success" : "failure", sha("e"), { event: "workflow_run", name }));
      c.gh.jobs[id] = [job(jobName, [["Republish the site with this result", conclusion]])];
    };

    it("wakes the Release Manager once per failed republish run, not again on the next pass", async () => {
      ctx = await setup();
      const c = ctx;
      const rm = await withRm(c);
      installRun(c, 61, "site");
      await c.service.run();
      expect(c.woken.filter((w) => w.agentId === rm.id)).toHaveLength(1);
      const made = await c.failingTickets();
      expect(c.woken.find((w) => w.agentId === rm.id)!.ticketId).toBe(made[0]!.id);
      expect((await c.notesOn(made[0]!.id)).some((t) => t.includes("Told the Release Manager"))).toBe(true);
      await c.service.run();
      expect(c.woken.filter((w) => w.agentId === rm.id)).toHaveLength(1);
    });

    it("stays quiet for a failed install job, a passing republish, another workflow's site job, and a company with no Release Manager", async () => {
      ctx = await setup();
      const c = ctx;
      const rm = await withRm(c);
      installRun(c, 62, "install");
      installRun(c, 63, "site", "success");
      installRun(c, 64, "site", "failure", "Some other workflow");
      await c.service.run();
      expect(c.woken.filter((w) => w.agentId === rm.id)).toHaveLength(0);
      ctx = await (async () => {
        await c.app.close();
        await c.close();
        return setup();
      })();
      installRun(ctx, 65, "site");
      await ctx.service.run();
      expect(await ctx.failingTickets()).toHaveLength(1);
    });
  });

  it("BOS-1641's case: says where main was and the last green commit, and 'no suspect' when no commit since touched the failing test", async () => {
    ctx = await setup();
    const c = ctx;
    const colId = (await c.work.board(c.project.id)).columns.at(-1)!.id;
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: "Unrelated merge", systemState: "done", columnId: colId, assigneeAgentId: c.dev.id, mergeCommit: sha("d") });
    c.gh.runs = [run(31, "failure", sha("d"), { event: "schedule" }), run(30, "success", sha("c"))];
    c.gh.jobs[31] = [job("test", [["Run tests", "failure"]])];
    c.gh.log = "FAIL test/a.test.ts > adds\nError: expected 1 to be 2";
    c.gh.compare[`${sha("c")}...${sha("d")}`] = { commits: [{ sha: sha("d"), message: "Merge unrelated", parents: [sha("c")] }], files: ["apps/web/src/page.tsx"] };
    await c.service.run();
    const [made] = await c.failingTickets();
    expect(made!.body).not.toContain("First failing commit");
    expect(made!.body).toContain(`Main was at ${sha("d").slice(0, 8)}`);
    expect(made!.body).toContain(`Last green run of "CI": main at ${sha("c").slice(0, 8)}`);
    expect(made!.body).toContain("No suspect");
    expect(made!.body).toContain("Don't undo a commit");
    expect(made!.body).toContain("doesn't make it the cause");
    expect(await c.service.suspectsFor(c.project.id, made!.id)).toEqual([]);
  });

  it("ranks the commits since the last green run by the failing job's files, lists only main's own commits, and gives the ticket to the top suspect's author", async () => {
    ctx = await setup();
    const c = ctx;
    const colId = (await c.work.board(c.project.id)).columns.at(-1)!.id;
    const base = { companyId: c.company.id, projectId: c.project.id, systemState: "done" as const, columnId: colId };
    const [other] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Omar", role: "worker", agentKind: "claude" }).returning();
    await c.db.insert(tickets).values({ ...base, title: "Changed the test", assigneeAgentId: c.dev.id, mergeCommit: sha("c") });
    await c.db.insert(tickets).values({ ...base, title: "Newest, CI file only", assigneeAgentId: other!.id, mergeCommit: sha("d") });
    const wf = { path: ".github/workflows/ci.yml" };
    c.gh.runs = [run(41, "failure", sha("d"), wf), run(40, "success", sha("a"), wf)];
    c.gh.jobs[41] = [job("test", [["Run tests", "failure"]])];
    c.gh.log = "FAIL test/a.test.ts > adds\nError: expected 1 to be 2";
    // Main: a (green) ← b ← c ← d (failed). e is an inner branch commit of c's merge: never listed apart.
    c.gh.compare[`${sha("a")}...${sha("d")}`] = {
      commits: [
        { sha: sha("b"), message: "Merge web change", parents: [sha("a")] },
        { sha: sha("e"), message: "wip", parents: [sha("b")] },
        { sha: sha("c"), message: "Merge test change", parents: [sha("b"), sha("e")] },
        { sha: sha("d"), message: "Merge CI change", parents: [sha("c")] },
      ],
      files: [],
    };
    c.gh.compare[`${sha("a")}...${sha("b")}`] = { commits: [], files: ["apps/web/src/page.tsx"] };
    c.gh.compare[`${sha("b")}...${sha("c")}`] = { commits: [], files: ["apps/server/test/a.test.ts"] };
    c.gh.compare[`${sha("c")}...${sha("d")}`] = { commits: [], files: [".github/workflows/ci.yml"] };
    await c.service.run();
    const [made] = await c.failingTickets();
    const suspects = await c.service.suspectsFor(c.project.id, made!.id);
    expect(suspects!.map((s) => s.sha)).toEqual([sha("c"), sha("d")]);
    expect(suspects![0]!.reason).toContain("test/a.test.ts");
    expect(suspects![1]!.reason).toContain("workflow file");
    expect(made!.body).toContain(`1. ${sha("c").slice(0, 8)} "Merge test change"`);
    expect(made!.body).toContain('(ticket "Changed the test")');
    expect(made!.body).toMatch(new RegExp(`Also since the last green run.*${sha("b").slice(0, 8)}`));
    expect(made!.body).not.toContain(sha("e").slice(0, 8));
    expect(made!.body).not.toContain("No suspect");
    expect(made!.assigneeAgentId).toBe(c.dev.id);
  });

  it("R40: records the red's job, step, named files and scope, resolving a package-relative name through main's tree", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(61, "failure", sha("d"), { path: ".github/workflows/ci.yml" })];
    c.gh.jobs[61] = [job("test", [["Run tests", "failure"]])];
    c.gh.log = "FAIL test/a.test.ts > adds\nError: expected 1 to be 2";
    c.gh.tree = ["package.json", "apps/server/test/a.test.ts", "apps/web/src/page.tsx", ".github/workflows/ci.yml"];
    await c.service.run();
    const [red] = await mainCiFailures(c.db, c.project.id);
    expect(red).toMatchObject({ job: "test", step: "Run tests", named: ["test/a.test.ts"], scope: [".github/workflows/ci.yml", "apps/server/"] });
  });

  it("R40: leaves the scope unknown when main's tree can't be read", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(62, "failure", sha("d"))];
    c.gh.jobs[62] = [job("test", [["Run tests", "failure"]])];
    c.gh.log = "FAIL test/a.test.ts > adds";
    await c.service.run();
    const [red] = await mainCiFailures(c.db, c.project.id);
    expect(red!.named).toEqual(["test/a.test.ts"]);
    expect(red!.scope).toBeNull();
  });

  it("says no commit broke it when main didn't move since the last green run, and says so when the token can't read commits", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(51, "failure", sha("d"), { event: "schedule" }), run(50, "success", sha("d"))];
    c.gh.jobs[51] = [job("test", [["Run tests", "failure"]])];
    await c.service.run();
    const [same] = await c.failingTickets();
    expect(same!.body).toContain("Main didn't change between the last green run and the first failure");
    expect(same!.body).toContain("No suspect");

    c.gh.runs = [run(53, "failure", sha("f"), { name: "Nightly" }), run(52, "success", sha("e"), { name: "Nightly" })];
    c.gh.jobs[53] = [job("e2e", [["Run e2e", "failure"]])];
    await c.service.run();
    const blind = (await c.failingTickets()).find((t) => t.title.includes("Nightly"));
    expect(blind!.body).toContain("Contents: Read-only");
    expect(blind!.body).toContain("No suspect");
    expect(await c.service.suspectsFor(c.project.id, blind!.id)).toEqual([]);
  });

  it("opens one ticket for a failing step, assigned to the ticket whose merge broke it, with the run link and the rule", async () => {
    ctx = await setup();
    const c = ctx;
    const [t] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: "Add widgets", systemState: "done", columnId: (await c.work.board(c.project.id)).columns.at(-1)!.id, assigneeAgentId: c.dev.id, mergeCommit: sha("b") }).returning();
    failedRun(c, 11, sha("b"));
    c.gh.log = "2026-11-11T03:17:02Z FAIL test/a.test.ts > adds\n2026-11-11T03:17:03Z Error: expected 1 to be 2";
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.assigneeAgentId).toBe(c.dev.id);
    expect(made[0]!.urgent).toBe(true); // every main-CI ticket is urgent, whoever it goes to (BOS-1635)
    expect(made[0]!.keptMarkBy).toBe("system"); // BOS-4466: the fix may take a kept place
    expect(made[0]!.body).toContain("https://github.com/leon/site/actions/runs/11");
    expect(made[0]!.body).toContain("test");
    expect(made[0]!.body).toContain("Run tests");
    expect(made[0]!.body).toContain("expected 1 to be 2");
    expect(made[0]!.body).toContain("Add widgets");
    expect(made[0]!.body).toContain(NEVER_WEAKEN);
    expect(c.woken).toEqual([{ agentId: c.dev.id, ticketId: made[0]!.id }]);
    expect(t).toBeTruthy();
  });

  it("with a token that reads runs but not logs or check-run annotations, still opens one ticket with link, job and step, and shows no fault", async () => {
    ctx = await setup();
    const c = ctx;
    failedRun(c, 40, sha("f"));
    c.gh.logError = new Error("HTTP 403");
    await c.service.run();
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.body).toContain("https://github.com/leon/site/actions/runs/40");
    expect(made[0]!.body).toContain("Run tests");
    expect(made[0]!.body).toContain("The job log couldn't be read");
    const [s] = await c.service.statuses();
    expect(s!.status.state).toBe("failing");
    expect("detail" in s!.status ? s!.status.detail : "").not.toMatch(/can't read/);
  });

  it("finds the breaking commit within the failing workflow only, ignoring other workflows' runs", async () => {
    ctx = await setup();
    const c = ctx;
    const colId = (await c.work.board(c.project.id)).columns.at(-1)!.id;
    const base = { companyId: c.company.id, projectId: c.project.id, systemState: "done" as const, columnId: colId };
    const [other] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Omar", role: "worker", agentKind: "claude" }).returning();
    await c.db.insert(tickets).values({ ...base, title: "Broke CI", assigneeAgentId: c.dev.id, mergeCommit: sha("c") });
    await c.db.insert(tickets).values({ ...base, title: "Newest change", assigneeAgentId: other!.id, mergeCommit: sha("d") });
    // Newest first. CI failed on c and d; the nightly passed on d (would cut a mixed walk short) and failed on b (would stretch it back).
    c.gh.runs = [
      run(30, "failure", sha("d")),
      run(29, "success", sha("d"), { name: "Nightly" }),
      run(28, "failure", sha("c")),
      run(27, "failure", sha("b"), { name: "Nightly" }),
      run(26, "success", sha("a")),
    ];
    c.gh.jobs[30] = [job("test", [["Run tests", "failure"]])];
    await c.service.run();
    const [made] = await c.failingTickets();
    expect(made!.assigneeAgentId).toBe(c.dev.id);
    expect(made!.body).toContain("Broke CI");
  });

  it("gives the ticket to the CEO, urgent, when the breaking ticket can't be told", async () => {
    ctx = await setup();
    failedRun(ctx, 12, sha("c"));
    await ctx.service.run();
    const [made] = await ctx.failingTickets();
    expect(made!.assigneeAgentId).toBe(ctx.ceo.id);
    expect(made!.urgent).toBe(true);
  });

  it("BOS-4139: a failed daily install test goes to the CEO whoever merged last, as one ticket for both machines, with no suspect commits", async () => {
    ctx = await setup();
    const c = ctx;
    // Dana, a foreground agent, merged the commit main is at: an ordinary red would be hers. This one is about the live website.
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: "Tidy the guides", systemState: "done", columnId: (await c.work.board(c.project.id)).columns.at(-1)!.id, assigneeAgentId: c.dev.id, mergeCommit: sha("f") });
    c.gh.runs = [run(71, "failure", sha("f"), { event: "schedule", name: "Daily install test" })];
    const step = "Run the install commands from the live website, unchanged";
    // Both machines run the same job name, so their failures are one key.
    c.gh.jobs[71] = [job("live install", [["Set up job", "success"], [step, "failure"]]), { ...job("live install", [["Set up job", "success"], [step, "failure"]]), id: 7101 }];
    c.gh.log = "FAIL: the live page shows no install command (no code box runs install-images.sh)";
    await c.service.run();
    const made = (await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title.startsWith("The website's install command fails its daily test"));
    expect(made).toHaveLength(1);
    expect(made[0]!.assigneeAgentId).toBe(c.ceo.id);
    expect(made[0]!.urgent).toBe(true);
    expect(made[0]!.title).toContain(step);
    expect(made[0]!.body).toContain("https://github.com/leon/site/actions/runs/71");
    expect(made[0]!.body).toContain("shows no install command");
    expect(made[0]!.body).not.toContain("Suspects");
    expect(made[0]!.body).not.toContain("Tidy the guides");
    expect(c.woken.filter((w) => w.agentId === c.ceo.id && w.ticketId === made[0]!.id)).toHaveLength(1);
    expect(c.woken.some((w) => w.agentId === c.dev.id)).toBe(false);
    // The next pass opens nothing new.
    await c.service.run();
    expect((await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title.startsWith("The website's install command fails its daily test"))).toHaveLength(1);
    // server_status reads the same run: red, with the run's link and the failing step (BOS-4139, ticket requirement 4).
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "fail", url: "https://github.com/leon/site/actions/runs/71", failedSteps: [{ job: "live install", step }] });
  });

  it("BOS-4139: the last daily install result is kept, green or red, and a cancelled run does not replace it", async () => {
    ctx = await setup();
    const c = ctx;
    expect(await latestDailyInstall(c.db, c.company.id)).toBeNull();
    const step = "Run the install commands from the live website, unchanged";
    const [first, second, third] = [-3, -2, -1].map((days) => `${daysFromToday(days)}T05:23:00Z`);
    const daily = (id: number, conclusion: string, createdAt: string) => run(id, conclusion, sha("a"), { event: "schedule", name: "Daily install test", createdAt });
    c.gh.runs = [daily(80, "success", first!)];
    c.gh.jobs[80] = [job("live install", [[step, "success"]])];
    await c.service.run();
    expect(await latestDailyInstall(c.db, c.company.id)).toEqual({ project: "Site", result: "pass", at: first, url: "https://github.com/leon/site/actions/runs/80", headSha: sha("a"), failedSteps: [] });
    // A cancelled run (a newer one on the same workflow) says nothing about the website: the green result stays.
    c.gh.runs = [daily(81, "cancelled", second!), ...c.gh.runs];
    await c.service.run();
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "pass", url: "https://github.com/leon/site/actions/runs/80" });
    // A red run replaces it.
    c.gh.runs = [daily(82, "failure", third!), ...c.gh.runs];
    c.gh.jobs[82] = [job("live install", [["Set up job", "success"], [step, "failure"]])];
    c.gh.log = "FAIL: command 1 from the live page did not install a healthy Boss Man";
    await c.service.run();
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "fail", url: "https://github.com/leon/site/actions/runs/82", at: third });
  });

  it("BOS-4139: a green daily install run that skipped both machines does not clear a failure or record a pass", async () => {
    ctx = await setup();
    const c = ctx;
    const step = "Run the install commands from the live website, unchanged";
    const daily = (id: number, conclusion: string) => run(id, conclusion, sha("a"), { event: "schedule", name: "Daily install test" });
    c.gh.log = "FAIL: command 1 from the live page did not install a healthy Boss Man";
    c.gh.runs = [daily(83, "failure")];
    c.gh.jobs[83] = [job("live install", [[step, "failure"]])];
    await c.service.run();
    const [ticket] = (await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title.startsWith("The website's install command"));
    // The hourly check found nothing new: the gate job ran, the machines did not.
    c.gh.runs = [daily(84, "success"), ...c.gh.runs];
    c.gh.jobs[84] = [job("gate (is there anything new to test?)", []), { ...job("live install", []), conclusion: "skipped" }];
    // Read twice: the second pass has no unread run and must still say the website is broken.
    for (let pass = 0; pass < 2; pass++) {
      await c.service.run();
      expect(await mainCiFailures(c.db, c.project.id)).toHaveLength(1);
      expect(await c.notesOn(ticket!.id)).toEqual([]);
      expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "fail", url: "https://github.com/leon/site/actions/runs/83" });
      expect((await c.service.statuses())[0]!.status.state).toBe("failing");
    }
    // A run whose machines did pass clears it.
    c.gh.runs = [daily(85, "success"), ...c.gh.runs];
    c.gh.jobs[85] = [job("live install", [[step, "success"]])];
    await c.service.run();
    expect(await mainCiFailures(c.db, c.project.id)).toHaveLength(0);
    expect((await c.notesOn(ticket!.id)).join("\n")).toContain("the install commands ran and passed");
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "pass", url: "https://github.com/leon/site/actions/runs/85" });
    expect((await c.service.statuses())[0]!.status.state).toBe("green");
  });

  const INSTALL = "Run the install commands from the live website, unchanged";
  const dailyRun = (id: number, conclusion: string) => run(id, conclusion, sha("a"), { event: "schedule", name: "Daily install test" });
  const gateJob = (checkout: "success" | "failure") => job("gate (is there anything new to test?)", [["Run actions/checkout@v7", checkout]]);
  const skippedMachines = { ...job("live install", []), conclusion: "skipped" };
  const dailyTickets = async (c: NonNullable<typeof ctx>) => (await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title.includes("daily"));

  it("BOS-4139: the step the watcher reads as the website's own is the one the workflow runs", () => {
    const yml = readFileSync(new URL("../../../.github/workflows/live-install-test.yml", import.meta.url), "utf8");
    expect(yml).toContain(`- name: ${DAILY_INSTALL_STEP}\n`);
    expect(DAILY_INSTALL_STEP).toBe(INSTALL);
  });

  it("BOS-4225: a gate-only daily install run stores no result but records when the workflow was first seen", async () => {
    ctx = await setup();
    const c = ctx;
    // Ordinary CI says nothing about the daily install workflow.
    c.gh.runs = [run(94, "success", sha("a"))];
    await c.service.run();
    const [before] = await c.db.select().from(settings).where(eq(settings.key, `main_ci:${c.project.id}`));
    expect((before!.value as { dailyInstallSeenAt?: string }).dailyInstallSeenAt).toBeUndefined();

    // A gate-only daily run tests nothing, so no result is stored, but the workflow has now been seen.
    c.gh.runs = [dailyRun(95, "success"), ...c.gh.runs];
    c.gh.jobs[95] = [gateJob("success"), skippedMachines];
    await c.service.run();
    expect(await latestDailyInstall(c.db, c.company.id)).toBeNull();
    const [after] = await c.db.select().from(settings).where(eq(settings.key, `main_ci:${c.project.id}`));
    const seenAt = (after!.value as { dailyInstallSeenAt?: string }).dailyInstallSeenAt;
    expect(Number.isFinite(Date.parse(seenAt ?? ""))).toBe(true);
  });

  it("BOS-4139: a red gate after a pass keeps the pass, opens a quiet could-not-run ticket, and the next gate clears it", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [dailyRun(100, "success")];
    c.gh.jobs[100] = [gateJob("success"), job("live install", [[INSTALL, "success"]])];
    await c.service.run();
    c.gh.runs = [dailyRun(101, "failure"), ...c.gh.runs];
    c.gh.jobs[101] = [gateJob("failure"), skippedMachines];
    c.gh.log = "Error: The requested URL returned error: 503";
    await c.service.run();
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "pass", url: "https://github.com/leon/site/actions/runs/100" });
    const made = await dailyTickets(c);
    expect(made).toHaveLength(1);
    expect(made[0]!.title).toBe("The daily install test could not run cleanly: gate (is there anything new to test?) / Run actions/checkout@v7");
    expect(made[0]!.urgent).toBe(false);
    expect(made[0]!.keptMarkBy).toBeNull();
    expect(made[0]!.assigneeAgentId).toBe(c.ceo.id);
    expect(made[0]!.body).toContain("does not say the website's install command is broken");
    expect(made[0]!.body).toContain("https://github.com/leon/site/actions/runs/101");
    expect(made[0]!.body).not.toContain("would not end up");
    // The next hourly check finds nothing new: its gate passed, so the ticket is over, and nothing was tested.
    c.gh.runs = [dailyRun(102, "success"), ...c.gh.runs];
    c.gh.jobs[102] = [gateJob("success"), skippedMachines];
    await c.service.run();
    expect(await mainCiFailures(c.db, c.project.id)).toHaveLength(0);
    expect((await c.notesOn(made[0]!.id)).join("\n")).toContain("its first job passed");
    expect((await c.service.statuses())[0]!.status.state).toBe("green");
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "pass", url: "https://github.com/leon/site/actions/runs/100" });
  });

  it("BOS-4139: a red gate while a real install failure is open leaves it open, and only a real install clears it", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.log = "FAIL: command 1 from the live page did not install a healthy Boss Man";
    c.gh.runs = [dailyRun(110, "failure")];
    c.gh.jobs[110] = [gateJob("success"), job("live install", [[INSTALL, "failure"]])];
    await c.service.run();
    const [real] = await dailyTickets(c);
    c.gh.runs = [dailyRun(111, "failure"), ...c.gh.runs];
    c.gh.jobs[111] = [gateJob("failure"), skippedMachines];
    await c.service.run();
    expect(await mainCiFailures(c.db, c.project.id)).toHaveLength(2);
    expect(await c.notesOn(real!.id)).toEqual([]);
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "fail", url: "https://github.com/leon/site/actions/runs/110", failedSteps: [{ job: "live install", step: INSTALL }] });
    // The gate passes again with nothing new to test: the gate's ticket clears, the website's does not.
    c.gh.runs = [dailyRun(112, "success"), ...c.gh.runs];
    c.gh.jobs[112] = [gateJob("success"), skippedMachines];
    await c.service.run();
    expect((await mainCiFailures(c.db, c.project.id)).map((f) => f.ticketId)).toEqual([real!.id]);
    expect(await c.notesOn(real!.id)).toEqual([]);
    expect((await c.service.statuses())[0]!.status.state).toBe("failing");
  });

  it("BOS-4139: a lost machine, and one machine that could not run while the other passed, neither fail nor pass the website", async () => {
    ctx = await setup();
    const c = ctx;
    const amd = job("live install", [["Run actions/checkout@v7", "success"], [INSTALL, "failure"]]);
    c.gh.log = "FAIL: command 1 from the live page did not install a healthy Boss Man";
    c.gh.runs = [dailyRun(120, "failure")];
    c.gh.jobs[120] = [gateJob("success"), amd];
    await c.service.run();
    const [real] = await dailyTickets(c);
    // One machine passes, the other fails at checkout: the open website failure stays, and the last result is still that fail.
    c.gh.runs = [dailyRun(121, "failure"), ...c.gh.runs];
    c.gh.jobs[121] = [gateJob("success"), job("live install", [[INSTALL, "success"]]), { ...job("live install", [["Run actions/checkout@v7", "failure"], [INSTALL, "skipped"]]), id: 7101 }];
    await c.service.run();
    expect(await c.notesOn(real!.id)).toEqual([]);
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "fail", url: "https://github.com/leon/site/actions/runs/120" });
    // GitHub loses the machine mid-install: the install step is red, but it is not the website, and not the website's ticket.
    c.gh.runs = [dailyRun(122, "failure"), ...c.gh.runs];
    c.gh.jobs[122] = [gateJob("success"), amd];
    c.gh.jobAnnotations[amd.id] = [{ message: "The hosted runner lost communication with the server." }];
    await c.service.run();
    expect(await c.notesOn(real!.id)).toEqual([]);
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "fail", url: "https://github.com/leon/site/actions/runs/120" });
    expect((await dailyTickets(c)).map((t) => t.title).sort()).toContain("The daily install test could not run cleanly: live install / (machine lost)");
    // Both machines install: everything clears.
    c.gh.runs = [dailyRun(123, "success"), ...c.gh.runs];
    c.gh.jobs[123] = [gateJob("success"), job("live install", [[INSTALL, "success"]])];
    await c.service.run();
    expect(await mainCiFailures(c.db, c.project.id)).toHaveLength(0);
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "pass", url: "https://github.com/leon/site/actions/runs/123" });
  });

  it("BOS-4139: the job's time limit counts against the website only when the install step was the one cut off", async () => {
    ctx = await setup();
    const c = ctx;
    const cut = (install: string) => ({ ...job("live install", [["Set up job", "success"], [INSTALL, install]]), conclusion: "cancelled", runner: "GitHub Actions 1" });
    const limit = [{ message: "The job running on runner GitHub Actions 1 has exceeded the maximum execution time of 60 minutes." }];
    c.gh.log = "…";
    c.gh.runs = [dailyRun(130, "cancelled")];
    c.gh.jobs[130] = [cut("skipped")];
    c.gh.jobAnnotations[cut("skipped").id] = limit;
    await c.service.run();
    expect(await latestDailyInstall(c.db, c.company.id)).toBeNull();
    c.gh.runs = [dailyRun(131, "cancelled"), ...c.gh.runs];
    c.gh.jobs[131] = [cut("cancelled")];
    await c.service.run();
    expect(await latestDailyInstall(c.db, c.company.id)).toMatchObject({ result: "fail", failedSteps: [{ job: "live install", step: "(timed out)" }] });
    expect((await dailyTickets(c)).map((t) => t.title).sort()).toEqual([
      "The daily install test could not run cleanly: live install / (timed out outside the install)",
      "The website's install command fails its daily test: live install / (timed out)",
    ]);
  });

  it("BOS-4139: a ticket the CEO opened by hand for the daily install failure is not opened a second time", async () => {
    ctx = await setup();
    const c = ctx;
    const step = "Run the install commands from the live website, unchanged";
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: `The website's install command fails its daily test: live install / ${step}`, systemState: "ready", columnId: (await c.work.board(c.project.id)).columns[0]!.id, assigneeAgentId: c.ceo.id });
    c.gh.runs = [run(90, "failure", sha("f"), { event: "schedule", name: "Daily install test" })];
    c.gh.jobs[90] = [job("live install", [["Set up job", "success"], [step, "failure"]])];
    c.gh.log = "FAIL: x";
    await c.service.run();
    expect((await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title.startsWith("The website's install command fails its daily test"))).toHaveLength(1);
  });

  it("gives the ticket to the CEO, not a background-lane agent, and names them as a lead (BOS-1635)", async () => {
    ctx = await setup();
    const c = ctx;
    const [bg] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Bea", title: "Background Developer", role: "worker", agentKind: "claude" }).returning();
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: "Tidy helpers", systemState: "done", columnId: (await c.work.board(c.project.id)).columns.at(-1)!.id, assigneeAgentId: bg!.id, mergeCommit: sha("e") });
    failedRun(c, 15, sha("e"));
    await c.service.run();
    const [made] = await c.failingTickets();
    expect(made!.assigneeAgentId).toBe(c.ceo.id);
    expect(made!.urgent).toBe(true);
    expect(made!.body).toContain("Lead: Bea");
    expect(made!.body).toContain("Tidy helpers");
  });

  it("adds a later failed run to the open ticket instead of opening another", async () => {
    ctx = await setup();
    failedRun(ctx, 13, sha("c"));
    await ctx.service.run();
    failedRun(ctx, 14, sha("d"));
    await ctx.service.run();
    const made = await ctx.failingTickets();
    expect(made).toHaveLength(1);
    expect(await ctx.notesOn(made[0]!.id)).toEqual([expect.stringContaining("actions/runs/14")]);
    // The same run read again changes nothing.
    await ctx.service.run();
    expect(await ctx.notesOn(made[0]!.id)).toHaveLength(1);
  });

  it("opens a separate ticket for each distinct failing step", async () => {
    ctx = await setup();
    failedRun(ctx, 15, sha("e"), [["Typecheck", "failure"], ["Run tests", "failure"]]);
    await ctx.service.run();
    const made = await ctx.failingTickets();
    expect(made.map((t) => t.title).sort()).toEqual(["Main's CI is failing: CI / test / Run tests", "Main's CI is failing: CI / test / Typecheck"]);
  });

  it("doesn't open a duplicate when a pass fails part-way through several new tickets", async () => {
    ctx = await setup();
    const c = ctx;
    failedRun(c, 30, sha("e"), [["Typecheck", "failure"], ["Run tests", "failure"]]);
    let calls = 0;
    const flaky = mainCiService(c.db, {
      gitHosts: { workflowRuns: async () => c.gh.runs, runJobs: async (_a: unknown, _b: unknown, id: number) => c.gh.jobs[id] ?? [], jobLog: async () => "", commitAnnotations: async () => [] } as never,
      gitToken: async () => "tok",
      createTicket: (projectId, input) => {
        if (++calls === 2) throw new Error("db hiccup");
        return c.work.createTicket(projectId, input);
      },
    });
    await flaky.run();
    expect(await c.failingTickets()).toHaveLength(1);
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(2);
  });

  it("says on the ticket when main is green again, and a second break opens a new ticket", async () => {
    ctx = await setup();
    failedRun(ctx, 16, sha("c"));
    await ctx.service.run();
    ctx.gh.runs.unshift(run(17, "success", sha("d")));
    await ctx.service.run();
    const [first] = await ctx.failingTickets();
    expect((await ctx.notesOn(first!.id)).join("\n")).toContain("green again");
    // Green stays quiet on the next pass.
    await ctx.service.run();
    expect(await ctx.notesOn(first!.id)).toHaveLength(1);
    // Breaks again: the old ticket is still open but was told it's green, so a fresh one opens.
    failedRun(ctx, 18, sha("e"));
    await ctx.service.run();
    expect(await ctx.failingTickets()).toHaveLength(2);
  });

  // BOS-1703: main's red run 43981883165 was hidden by a newer finished run of the same workflow.
  const redImagesRun = (c: Awaited<ReturnType<typeof setup>>) => {
    c.gh.runs.unshift(run(41, "failure", sha("a")));
    // Run 43981883165's shape: images (amd64) red; check, host-steps and web-browser skipped.
    const skipped = (name: string): WorkflowJob => ({ ...job(name, []), conclusion: "skipped" });
    c.gh.jobs[41] = [
      skipped("check"),
      skipped("host-steps"),
      skipped("web-browser"),
      job("images (amd64)", [["Set up", "success"], ["Shell script tests", "failure"]]),
    ];
  };

  it("sees a red run that a newer cancelled run and a queued run sit on top of (BOS-1703)", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs.unshift(run(40, "success", sha("9")));
    await c.service.run(); // main is green; run 40 is recorded
    redImagesRun(c);
    c.gh.runs.unshift(run(42, "cancelled", sha("b")), run(43, null, sha("c"), { status: "queued" }));
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.title).toBe("Main's CI is failing: CI / images (amd64) / Shell script tests");
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(1);
  });

  it("opens nothing new when a ticket for the same failure was opened by hand (BOS-1703)", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs.unshift(run(40, "success", sha("9")));
    await c.service.run();
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: "Main's CI is failing: images (amd64) Shell script tests", systemState: "in_progress", columnId: (await c.work.board(c.project.id)).columns[0]!.id });
    redImagesRun(c);
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(1); // only the hand-made one
    expect((await c.failingTickets())[0]!.title).not.toContain("CI / images");
  });

  // BOS-2468: main's red runs 45086716176 (CI #4297) and 45306147031 (#4668) started before a newer run and finished
  // after it. The single "last seen" mark had moved to the newer run, and only runs listed above it were read.
  it("reads a red run that finished after a newer run the last pass already read (BOS-2468)", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(4296, "success", sha("a"), { updatedAt: "2026-11-23T00:04:00Z" })];
    await c.service.run();
    // 00:20: #4298 (started 24 s after #4297) has finished green; #4297 is still going.
    c.gh.runs = [run(4298, "success", sha("c"), { updatedAt: "2026-11-23T00:13:05Z" }), run(4297, null, sha("b"), { createdAt: new Date().toISOString() }), ...c.gh.runs];
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(0);
    // 00:30: #4297 has finished red, after #4298 and #4299.
    c.gh.runs = [run(4299, "success", sha("d"), { updatedAt: "2026-11-23T00:24:29Z" }), run(4298, "success", sha("c"), { updatedAt: "2026-11-23T00:13:05Z" }), run(4297, "failure", sha("b"), { updatedAt: "2026-11-23T00:25:27Z" }), run(4296, "success", sha("a"), { updatedAt: "2026-11-23T00:04:00Z" })];
    c.gh.jobs[4297] = [job("check-worker-image", [["Set up", "success"], ["The project's typecheck and tests inside the worker image", "failure"]])];
    await c.service.run();
    const made = await c.failingTickets();
    expect(made.map((t) => t.title)).toEqual(["Main's CI is failing: CI / check-worker-image / The project's typecheck and tests inside the worker image"]);
    expect(made[0]!.body).toContain("actions/runs/4297");
    // Read once: the next pass adds nothing.
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(1);
    expect(await c.notesOn(made[0]!.id)).toEqual([]);
  });

  it("pages back to the last pass's mark when more runs than one page started meanwhile (BOS-2468)", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(1000, "success", sha("a"))];
    await c.service.run();
    // A long server update: 150 green runs start after a red one, all finished by the next pass.
    failedRun(c, 1001, sha("b"));
    for (let id = 1002; id <= 1151; id++) c.gh.runs.unshift(run(id, "success", sha("c")));
    c.gh.calls = 0;
    await c.service.run();
    expect(c.gh.calls).toBe(2);
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.body).toContain("actions/runs/1001");
  });

  it("reads a quiet workflow's newest run even when it is older than every page, once, without duplicates (BOS-2664)", async () => {
    ctx = await setup();
    const c = ctx;
    // 150 green CI runs on main; the manual Release failed long before them, so no page holds it.
    for (let id = 1000; id <= 1149; id++) c.gh.runs.unshift(run(id, "success", sha("c")));
    const release = run(50, "failure", sha("b"), { name: "Release", event: "workflow_dispatch" });
    c.gh.quiet = [release, run(1149, "success", sha("c"))];
    c.gh.jobs[50] = [job("publish", [["Set up", "success"], ["Push images", "failure"]])];
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.title).toContain("Release");
    expect(made[0]!.body).toContain("actions/runs/50");
    // A second pass reads nothing new and opens nothing more.
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(1);
  });

  it("records why runs weren't read when more ran between two passes than it pages back through (BOS-2468)", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(1000, "success", sha("a"))];
    await c.service.run();
    failedRun(c, 1001, sha("b"));
    for (let id = 1002; id <= 1601; id++) c.gh.runs.unshift(run(id, "success", sha("c")));
    await c.service.run();
    // The red run is past the 500 runs read: no ticket, but a recorded reason, on the activity log and the Settings line.
    expect(await c.failingTickets()).toHaveLength(0);
    const gaps = (await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "main_ci_gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.summary).toContain("more than 500 runs");
    const [s] = await c.service.statuses();
    expect("detail" in s!.status ? s!.status.detail : "").toContain("weren't checked");
    // Said once: the next pass starts from where this one read to.
    c.gh.calls = 0;
    await c.service.run();
    expect(c.gh.calls).toBe(1);
    expect((await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "main_ci_gap")).toHaveLength(1);
  });

  it("carries the old single mark over: a red run below it that finished late is read, older ones are not (BOS-2468)", async () => {
    ctx = await setup();
    const c = ctx;
    await c.db.insert(settings).values({ key: `main_ci:${c.project.id}`, value: { status: { state: "green", detail: "", at: "" }, seen: { CI: "100:1" }, open: {} } });
    c.gh.runs = [run(102, "success", sha("d")), run(101, "failure", sha("c")), run(100, "success", sha("b")), run(99, "failure", sha("a"))];
    c.gh.jobs[101] = [job("test", [["Run tests", "failure"]])];
    c.gh.jobs[99] = [job("old", [["Run tests", "failure"]])];
    await c.service.run();
    const made = await c.failingTickets();
    expect(made.map((t) => t.title)).toEqual(["Main's CI is failing: CI / test / Run tests"]);
  });

  it("reads a run held back by a still-going older run once that finishes, however many passes later (BOS-2468)", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(200, "success", sha("a"))];
    await c.service.run();
    c.gh.runs.unshift(run(201, null, sha("b"), { createdAt: new Date().toISOString() }));
    for (let id = 202; id <= 260; id++) c.gh.runs.unshift(run(id, "success", sha("c")));
    await c.service.run();
    for (let id = 261; id <= 340; id++) c.gh.runs.unshift(run(id, "success", sha("c")));
    await c.service.run();
    // Run 201 is now on page 2: the mark stayed below it, so the pass pages back and reads it.
    const at = c.gh.runs.findIndex((r) => r.id === 201);
    c.gh.runs[at] = run(201, "failure", sha("b"));
    c.gh.jobs[201] = [job("test", [["Run tests", "failure"]])];
    await c.service.run();
    expect((await c.failingTickets()).map((t) => t.body)).toEqual([expect.stringContaining("actions/runs/201")]);
  });

  it("ignores pull request runs and runs that are still going", async () => {
    ctx = await setup();
    ctx.gh.runs.unshift(run(19, "failure", sha("a"), { event: "pull_request" }), run(20, null, sha("b")));
    await ctx.service.run();
    expect(await ctx.failingTickets()).toHaveLength(0);
  });

  it("stays quiet and says why when there's no GitHub, no token or the token can't read runs", async () => {
    ctx = await setup({ github: false });
    await ctx.service.run();
    expect(ctx.gh.calls).toBe(0);
    expect((await ctx.service.statuses())[0]!.status.state).toBe("no_github");
    await ctx.app.close();
    await ctx.close();

    ctx = await setup({ token: undefined });
    await ctx.service.run();
    expect(ctx.gh.calls).toBe(0);
    expect((await ctx.service.statuses())[0]!.status.state).toBe("no_token");
    await ctx.app.close();
    await ctx.close();

    ctx = await setup();
    ctx.gh.runsError = new GitHostError(403, "Resource not accessible by integration");
    await ctx.service.run();
    const [s] = await ctx.service.statuses();
    expect(s!.status.state).toBe("unreadable");
    expect(await ctx.failingTickets()).toHaveLength(0);
  });

  it("does nothing while the owner's switch is off, and the switch is on by default", async () => {
    ctx = await setup();
    expect(await ctx.service.isOn()).toBe(true);
    await ctx.service.setOn(false);
    failedRun(ctx, 21, sha("c"));
    await ctx.service.run();
    expect(ctx.gh.calls).toBe(0);
    expect(await ctx.failingTickets()).toHaveLength(0);
    expect((await ctx.service.statuses())[0]!.status.state).toBe("off");
    const r = await ctx.req("PUT", "/api/settings/main-ci", { on: true });
    expect(r.json()).toMatchObject({ on: true });
  });

  describe("BOS-3969: GitHub hiccups (startup_failure / cancelled with no failing job) are re-run, not reported as code faults", () => {
    it("does not open a failure ticket for a startup_failure run with no jobs; re-runs it once (capped) and records the hiccup", async () => {
      ctx = await setup({ ciToken: "ci-tok" });
      const c = ctx;
      c.gh.runs = [run(701, "startup_failure", sha("a"))];
      c.gh.jobs[701] = [];
      await c.service.run();
      expect(await c.failingTickets()).toHaveLength(0);
      expect(c.gh.reruns).toEqual([{ id: 701, token: "ci-tok" }]);
      const hiccups1 = (await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "main_ci_hiccup");
      expect(hiccups1).toHaveLength(1);
      expect(hiccups1[0]!.summary).toContain("requested a re-run");
      const [status] = await c.service.statuses();
      expect(status!.status.state).toBe("green");
      expect("detail" in status!.status ? status!.status.detail : "").toContain("GitHub hiccup");

      // Polling again while attempt 1 is still shown does not re-run again.
      await c.service.run();
      expect(c.gh.reruns).toHaveLength(1);

      // Attempt 2 also hits startup_failure: capped at 1 re-run, still no "fix the code" ticket,
      // but opens a plain-English hiccup/workflow ticket so broken YAML is never a silent blind spot.
      c.gh.runs = [run(701, "startup_failure", sha("a"), { attempt: 2, path: ".github/workflows/ci.yml", updatedAt: "2026-11-11T03:25:00Z" })];
      await c.service.run();
      expect(await c.failingTickets()).toHaveLength(0);
      expect(c.gh.reruns).toHaveLength(1);
      const hiccups2 = (await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "main_ci_hiccup");
      expect(hiccups2).toHaveLength(2);
      expect(hiccups2[1]!.summary).toContain("already re-run once");
      const hiccupTickets = (await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title.startsWith("Main's CI couldn't start"));
      expect(hiccupTickets).toHaveLength(1);
      expect(hiccupTickets[0]!.assigneeAgentId).toBe(c.ceo.id);
      expect(hiccupTickets[0]!.body).toContain(".github/workflows/ci.yml");
      expect(hiccupTickets[0]!.body).not.toContain(NEVER_WEAKEN);
      expect(await mainCiFailures(c.db, c.project.id)).toHaveLength(0);

      // A later green run clears the hiccup ticket.
      c.gh.runs.unshift(run(702, "success", sha("b"), { updatedAt: "2026-11-11T03:30:00Z" }));
      await c.service.run();
      expect((await c.notesOn(hiccupTickets[0]!.id)).join("\n")).toContain("green again");
    });

    it("does not open a failure ticket or clear an open failure for a cancelled run with no failing jobs; re-runs it once", async () => {
      ctx = await setup();
      const c = ctx;
      // An existing genuine failure is open on CI.
      failedRun(c, 710, sha("a"));
      await c.service.run();
      const openBefore = await c.failingTickets();
      expect(openBefore).toHaveLength(1);

      // Next run is cancelled with web-browser/host-steps green and check cancelled (BOS-3968 shape).
      c.gh.runs.unshift(run(711, "cancelled", sha("b")));
      c.gh.jobs[711] = [
        job("web-browser", [["Run", "success"]]),
        job("host-steps", [["Run", "success"]]),
        { ...job("check", [["Run", "cancelled"]]), conclusion: "cancelled" },
      ];
      await c.service.run();
      // Still only the one original ticket, and it was NOT marked "green again".
      expect(await c.failingTickets()).toHaveLength(1);
      expect(await c.notesOn(openBefore[0]!.id)).toEqual([]);
      expect(c.gh.reruns).toEqual([{ id: 711, token: "tok" }]);
      const hiccups = (await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "main_ci_hiccup");
      expect(hiccups).toHaveLength(1);
      expect(hiccups[0]!.summary).toContain("cancelled");
      const [status] = await c.service.statuses();
      expect("detail" in status!.status ? status!.status.detail : "").toContain("GitHub hiccup");
    });

    it("records a refused re-run plainly and opens a non-code hiccup ticket instead of a code-fault ticket", async () => {
      ctx = await setup({ ciToken: "ci-tok" });
      const c = ctx;
      c.gh.rerunOk = false;
      c.gh.runs = [run(720, "startup_failure", sha("c"), { path: ".github/workflows/ci.yml" })];
      c.gh.jobs[720] = [];
      await c.service.run();
      expect(await c.failingTickets()).toHaveLength(0);
      // Tried GIT_CI_TOKEN first, then fell back to GIT_TOKEN.
      expect(c.gh.reruns).toEqual([
        { id: 720, token: "ci-tok" },
        { id: 720, token: "tok" },
      ]);
      const hiccups = (await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "main_ci_hiccup");
      expect(hiccups).toHaveLength(1);
      expect(hiccups[0]!.summary).toContain("refused the re-run");
      const made = (await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title.startsWith("Main's CI couldn't start"));
      expect(made).toHaveLength(1);
      expect(made[0]!.assigneeAgentId).toBe(c.ceo.id);
      expect(made[0]!.body).toContain("refused the automatic re-run");
      expect(made[0]!.body).not.toContain(NEVER_WEAKEN);
    });

    // BOS-4238: GitHub refused the second account's token as suspended (made-up wording): the owner's token (GIT_TOKEN, "tok")
    // is never asked to re-run, one card goes to the owner, and while the pause is on no re-run is asked of anyone.
    it("BOS-4238: a re-run refused for a suspended second account is never tried with GIT_TOKEN; one owner card; no hiccup ticket", async () => {
      ctx = await setup({ ciToken: "ci-tok" });
      const c = ctx;
      c.gh.answer = (_id, token) => (token === "ci-tok" ? { ok: false, status: 403, said: "Sorry. Your account was suspended. (made up)", why: "the git token can't re-run GitHub jobs; GitHub answered 403: Sorry. Your account was suspended. (made up)" } : { ok: true });
      c.gh.runs = [run(730, "startup_failure", sha("c"), { path: ".github/workflows/ci.yml" })];
      c.gh.jobs[730] = [];
      await c.service.run();
      expect(c.gh.reruns).toEqual([{ id: 730, token: "ci-tok" }]);
      const hiccups = (await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "main_ci_hiccup");
      expect(hiccups).toHaveLength(1);
      expect(hiccups[0]!.summary).toContain("GitHub CI is paused");
      expect(hiccups[0]!.summary).toContain("Sorry. Your account was suspended. (made up)");
      expect((hiccups[0]!.detail as { action: string }).action).toBe("rerun_paused");
      expect((await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title.startsWith("Main's CI couldn't start"))).toHaveLength(0);
      const cards = () => c.db.select({ q: decisions.question, tier: decisions.tier, status: decisions.status }).from(decisions).where(eq(decisions.companyId, c.company.id));
      expect(await cards()).toEqual([expect.objectContaining({ tier: "owner", status: "open", q: expect.stringContaining("Sorry. Your account was suspended. (made up)") })]);
      // Another hiccup while the pause is on: no call with either token, and still one card.
      c.gh.runs = [run(731, "startup_failure", sha("d"), { path: ".github/workflows/ci.yml" }), ...c.gh.runs];
      c.gh.jobs[731] = [];
      await c.service.run();
      expect(c.gh.reruns).toEqual([{ id: 730, token: "ci-tok" }]);
      expect(await cards()).toHaveLength(1);
    });

    it("BOS-4238: a re-run refused for missing permission (403 'not accessible') still falls back to GIT_TOKEN, with no pause and no card", async () => {
      ctx = await setup({ ciToken: "ci-tok" });
      const c = ctx;
      c.gh.answer = (_id, token) => (token === "ci-tok" ? { ok: false, status: 403, said: "Resource not accessible by personal access token", why: "the git token can't re-run GitHub jobs" } : { ok: true });
      c.gh.runs = [run(735, "startup_failure", sha("c"), { path: ".github/workflows/ci.yml" })];
      c.gh.jobs[735] = [];
      await c.service.run();
      expect(c.gh.reruns).toEqual([
        { id: 735, token: "ci-tok" },
        { id: 735, token: "tok" },
      ]);
      expect(await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id))).toEqual([]);
      const hiccups = (await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "main_ci_hiccup");
      expect(hiccups[0]!.summary).toContain("requested a re-run");
    });

    it("never auto-re-runs a cancelled workflow_dispatch run", async () => {
      ctx = await setup();
      const c = ctx;
      c.gh.runs = [run(725, "cancelled", sha("e"), { name: "Manual deploy", event: "workflow_dispatch", path: ".github/workflows/manual.yml" })];
      c.gh.jobs[725] = [{ ...job("resolve", [["Check", "cancelled"]]), conclusion: "cancelled" }];
      await c.service.run();
      expect(c.gh.reruns).toHaveLength(0);
      expect(await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).toHaveLength(0);
      const hiccups = (await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "main_ci_hiccup");
      expect(hiccups).toHaveLength(1);
      expect(hiccups[0]!.summary).toContain("non-push");
    });

    it("opens a plain-English startup_failure ticket without auto-re-running for non-push workflows like Release", async () => {
      ctx = await setup();
      const c = ctx;
      c.gh.runs = [run(726, "startup_failure", sha("f"), { name: "Release", event: "schedule", path: ".github/workflows/release.yml" })];
      c.gh.jobs[726] = [];
      await c.service.run();
      expect(c.gh.reruns).toHaveLength(0);
      expect(await c.failingTickets()).toHaveLength(0);
      const made = (await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title.startsWith("Main's CI couldn't start"));
      expect(made).toHaveLength(1);
      expect(made[0]!.title).toBe("Main's CI couldn't start: Release (startup_failure)");
      expect(made[0]!.assigneeAgentId).toBe(c.ceo.id);
      expect(made[0]!.body).toContain(".github/workflows/release.yml");
      expect(made[0]!.body).not.toContain(NEVER_WEAKEN);
      expect(await mainCiFailures(c.db, c.project.id)).toHaveLength(0);
    });

    it("treats a cancelled job cut off by timeout-minutes as a genuine failure, not a hiccup", async () => {
      ctx = await setup();
      const c = ctx;
      const timedJob: WorkflowJob = { ...job("check", [["Run tests", "cancelled"]]), id: 977, conclusion: "cancelled", runner: "GitHub Actions 4" };
      c.gh.runs = [run(728, "cancelled", sha("g"))];
      c.gh.jobs[728] = [timedJob];
      c.gh.jobAnnotations[977] = [{ message: "The job running on runner GitHub Actions 4 has exceeded the maximum execution time of 70 minutes." }];
      await c.service.run();
      expect(c.gh.reruns).toHaveLength(0);
      const made = await c.failingTickets();
      expect(made).toHaveLength(1);
      expect(made[0]!.title).toBe("Main's CI is failing: CI / check / (timed out)");
      expect(made[0]!.body).toContain("70-minute timeout-minutes");
      const [status] = await c.service.statuses();
      expect(status!.status.state).toBe("failing");
      // Next pass keeps the failing status.
      await c.service.run();
      const [statusAfter] = await c.service.statuses();
      expect(statusAfter!.status.state).toBe("failing");
    });

    it("still opens a failure ticket when a cancelled run actually has a failing job/step, or when a re-run fails genuinely", async () => {
      ctx = await setup();
      const c = ctx;
      c.gh.runs = [run(730, "cancelled", sha("d"))];
      c.gh.jobs[730] = [
        job("test", [["Run tests", "failure"]]),
        { ...job("web-browser", [["Run", "cancelled"]]), conclusion: "cancelled" },
      ];
      await c.service.run();
      const made = await c.failingTickets();
      expect(made).toHaveLength(1);
      expect(made[0]!.title).toBe("Main's CI is failing: CI / test / Run tests");
      expect(c.gh.reruns).toHaveLength(0);
      const [status] = await c.service.statuses();
      expect(status!.status.state).toBe("failing");
      // Next pass keeps the failing status rather than misclassifying the already-judged run as a hiccup.
      await c.service.run();
      const [statusAfter] = await c.service.statuses();
      expect(statusAfter!.status.state).toBe("failing");
    });
  });

  describe("BOS-4342: don't open a new ticket for a run on a commit older than a fix already on main", () => {
    const day = daysFromToday(0);
    const dayNow = () => new Date(`${day}T19:15:00Z`);

    it("matchesFailureCheck matches exact watcher titles (including 200-char truncation) and hand-titled tickets without prefix or cross-workflow false positives", () => {
      const f = { workflow: "CI", job: "check", step: "Run tests" };
      expect(matchesFailureCheck("Main's CI is failing: CI / check / Run tests", f)).toBe(true);
      expect(matchesFailureCheck("Main's CI is failing: CI / check / Run tests (slow)", f)).toBe(false);
      expect(matchesFailureCheck("Main's CI is failing: Nightly / check / Run tests", f)).toBe(false);
      expect(matchesFailureCheck("Main's CI is failing: check Run tests", f)).toBe(true);
      expect(matchesFailureCheck("Fix Run tests in check", f)).toBe(false);
      const longStep = "A very long failing step name ".repeat(10).trim();
      const truncated = `Main's CI is failing: CI / check-worker-image / ${longStep}`.slice(0, 200);
      expect(matchesFailureCheck(truncated, { workflow: "CI", job: "check-worker-image", step: longStep })).toBe(true);
    });

    it("skips opening a new ticket when a merged fix for the same check is ahead on main (compare status), and notes the older run on the fix ticket once", async () => {
      ctx = await setup({ now: dayNow });
      const c = ctx;
      const doneCol = (await c.work.board(c.project.id)).columns.at(-1)!.id;
      const [fix] = await c.db
        .insert(tickets)
        .values({
          companyId: c.company.id,
          projectId: c.project.id,
          title: "Main's CI is failing: CI / check / Run pnpm -r --no-bail --reporter-hide-prefix test",
          systemState: "done",
          outcome: "completed",
          columnId: doneCol,
          mergeCommit: sha("b"),
          mergedAt: new Date(`${day}T18:23:06Z`),
          stateChangedAt: new Date(`${day}T18:25:00Z`),
        })
        .returning();
      c.gh.compare[`${sha("a")}...${sha("b")}`] = {
        status: "ahead",
        commits: [{ sha: sha("b"), message: "Merge BOS-4303", parents: [sha("a")] }],
        files: ["apps/server/test/run-wakes.test.ts"],
      };
      c.gh.runs = [
        run(8532, "success", sha("b"), { createdAt: `${day}T18:23:10Z`, updatedAt: `${day}T18:24:00Z` }),
        run(8526, null, sha("a"), { createdAt: `${day}T17:47:09Z`, updatedAt: `${day}T18:24:00Z` }),
      ];
      await c.service.run();
      // Older run 8526 finishes red after the quick green run 8532 on the fix commit.
      c.gh.runs[1] = run(8526, "failure", sha("a"), { createdAt: `${day}T17:47:09Z`, updatedAt: `${day}T18:55:00Z` });
      c.gh.jobs[8526] = [job("check", [["Run pnpm -r --no-bail --reporter-hide-prefix test", "failure"]])];

      await c.service.run();
      // Only the original fix ticket exists: no duplicate opened, nobody woken, not added to state.open.
      expect((await c.failingTickets()).map((t) => t.id)).toEqual([fix!.id]);
      expect(c.woken).toEqual([]);
      expect(await mainCiFailures(c.db, c.project.id)).toEqual([]);
      const notes = await c.notesOn(fix!.id);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("actions/runs/8526");
      expect(notes[0]).toContain(sha("a").slice(0, 8));

      // Next pass doesn't duplicate the note or open a ticket.
      await c.service.run();
      expect(await c.notesOn(fix!.id)).toHaveLength(1);
      expect(await c.failingTickets()).toHaveLength(1);
    });

    it("falls back to commit/merge timestamps when GitHub compare isn't readable (403 token without Contents read)", async () => {
      ctx = await setup({ now: dayNow });
      const c = ctx;
      const doneCol = (await c.work.board(c.project.id)).columns.at(-1)!.id;
      await c.db.insert(tickets).values({
        companyId: c.company.id,
        projectId: c.project.id,
        title: "Earlier unrelated merge",
        systemState: "done",
        outcome: "completed",
        columnId: doneCol,
        mergeCommit: sha("a"),
        mergedAt: new Date(`${day}T17:31:48Z`),
      });
      const [fix] = await c.db
        .insert(tickets)
        .values({
          companyId: c.company.id,
          projectId: c.project.id,
          title: "Main's CI is failing: CI / check / Run tests",
          systemState: "done",
          outcome: "completed",
          columnId: doneCol,
          mergeCommit: sha("b"),
          mergedAt: new Date(`${day}T18:23:06Z`),
        })
        .returning();
      // c.gh.compare is empty -> compareDetail throws 403.
      c.gh.runs = [run(901, "failure", sha("a"), { createdAt: `${day}T17:47:09Z`, updatedAt: `${day}T18:55:00Z` })];
      c.gh.jobs[901] = [job("check", [["Run tests", "failure"]])];

      await c.service.run();
      expect((await c.failingTickets()).map((t) => t.id)).toEqual([fix!.id]);
      expect(c.woken).toEqual([]);
      expect((await c.notesOn(fix!.id))[0]).toContain("actions/runs/901");
    });

    it("also suppresses an older commit's failure when the merged fix ticket is still watching after a quick green run cleared state.open", async () => {
      ctx = await setup({ now: dayNow });
      const c = ctx;
      const watchCol = (await c.work.board(c.project.id)).columns[0]!.id;
      const [fix] = await c.db
        .insert(tickets)
        .values({
          companyId: c.company.id,
          projectId: c.project.id,
          title: "Main's CI is failing: CI / check / Run tests",
          body: "Boss Man opens one ticket for each failing step and adds later failed runs here.",
          systemState: "watching",
          columnId: watchCol,
          mergeCommit: sha("b"),
          mergedAt: new Date(`${day}T18:23:06Z`),
        })
        .returning();
      c.gh.compare[`${sha("a")}...${sha("b")}`] = { status: "ahead", commits: [{ sha: sha("b"), message: "Merge fix", parents: [sha("a")] }], files: [] };
      c.gh.runs = [
        run(911, "success", sha("b"), { createdAt: `${day}T18:23:10Z`, updatedAt: `${day}T18:24:00Z` }),
        run(910, null, sha("a"), { createdAt: `${day}T17:47:09Z`, updatedAt: `${day}T18:24:00Z` }),
      ];
      await c.service.run();
      c.gh.runs[1] = run(910, "failure", sha("a"), { createdAt: `${day}T17:47:09Z`, updatedAt: `${day}T18:55:00Z` });
      c.gh.jobs[910] = [job("check", [["Run tests", "failure"]])];

      await c.service.run();
      expect((await c.failingTickets()).map((t) => t.id)).toEqual([fix!.id]);
      expect(await mainCiFailures(c.db, c.project.id)).toEqual([]);
      expect((await c.notesOn(fix!.id))[0]).toContain("actions/runs/910");
    });

    it("suppresses an older commit's failure when a done ticket for that check (without its own mergeCommit) closed after the run and main has moved on (BOS-4335/BOS-4339 shape)", async () => {
      ctx = await setup({ now: dayNow });
      const c = ctx;
      const doneCol = (await c.work.board(c.project.id)).columns.at(-1)!.id;
      // Another ticket (e.g. BOS-4303) merged onto main after sha("a").
      await c.db.insert(tickets).values({
        companyId: c.company.id,
        projectId: c.project.id,
        title: "Main's CI is failing: CI / check / Run tests",
        systemState: "done",
        outcome: "completed",
        columnId: doneCol,
        mergeCommit: sha("b"),
        mergedAt: new Date(`${day}T18:23:06Z`),
      });
      // BOS-4335: closed as done without its own mergeCommit after sha("a")'s run started.
      const [closedWorker] = await c.db
        .insert(tickets)
        .values({
          companyId: c.company.id,
          projectId: c.project.id,
          title: "Main's CI is failing: CI / check-worker-image / Tests inside worker image",
          systemState: "done",
          outcome: "completed",
          columnId: doneCol,
          stateChangedAt: new Date(`${day}T18:45:00Z`),
        })
        .returning();
      c.gh.compare[`${sha("a")}...${sha("b")}`] = { status: "ahead", commits: [{ sha: sha("b"), message: "Merge fix", parents: [sha("a")] }], files: [] };
      c.gh.runs = [run(920, "failure", sha("a"), { headTimestamp: `${day}T17:31:48Z`, createdAt: `${day}T17:47:09Z`, updatedAt: `${day}T18:55:00Z` })];
      c.gh.jobs[920] = [job("check-worker-image", [["Tests inside worker image", "failure"]])];

      await c.service.run();
      const workerTickets = (await c.failingTickets()).filter((t) => t.title.includes("check-worker-image"));
      expect(workerTickets.map((t) => t.id)).toEqual([closedWorker!.id]);
      expect(c.woken).toEqual([]);
      expect((await c.notesOn(closedWorker!.id))[0]).toContain("actions/runs/920");
    });

    it("still opens a new ticket when the run is on the fix commit itself, on a newer commit after the fix, or the prior ticket was cancelled or for a different check", async () => {
      ctx = await setup({ now: dayNow });
      const c = ctx;
      const doneCol = (await c.work.board(c.project.id)).columns.at(-1)!.id;
      await c.db.insert(tickets).values([
        {
          companyId: c.company.id,
          projectId: c.project.id,
          title: "Main's CI is failing: CI / check / Run tests",
          systemState: "done",
          outcome: "completed",
          columnId: doneCol,
          mergeCommit: sha("b"),
          mergedAt: new Date(`${day}T18:23:06Z`),
        },
        {
          companyId: c.company.id,
          projectId: c.project.id,
          title: "Main's CI is failing: CI / check / Typecheck",
          systemState: "done",
          outcome: "cancelled",
          columnId: doneCol,
          mergeCommit: sha("b"),
          mergedAt: new Date(`${day}T18:23:06Z`),
        },
      ]);
      c.gh.compare[`${sha("c")}...${sha("b")}`] = { status: "behind", commits: [], files: [] };

      // 1. Failing on the fix commit itself (sha("b")): fix didn't work -> must open a new ticket.
      c.gh.runs = [run(930, "failure", sha("b"), { createdAt: `${day}T18:23:10Z`, updatedAt: `${day}T18:30:00Z` })];
      c.gh.jobs[930] = [job("check", [["Run tests", "failure"]])];
      await c.service.run();
      expect((await c.failingTickets()).filter((t) => t.title.endsWith("Run tests"))).toHaveLength(2);

      // 2. Cancelled fix ticket must not suppress an older commit's failure on Typecheck,
      // and a different check with no matching fixed ticket (Lint) still opens a ticket as today.
      c.gh.compare[`${sha("a")}...${sha("b")}`] = { status: "ahead", commits: [{ sha: sha("b"), message: "Merge", parents: [sha("a")] }], files: [] };
      c.gh.runs.unshift(run(931, "failure", sha("a"), { createdAt: `${day}T17:47:09Z`, updatedAt: `${day}T18:35:00Z` }));
      c.gh.jobs[931] = [job("check", [["Typecheck", "failure"], ["Lint", "failure"]])];
      await c.service.run();
      expect((await c.failingTickets()).filter((t) => t.title.endsWith("Typecheck"))).toHaveLength(2);
      expect((await c.failingTickets()).filter((t) => t.title === "Main's CI is failing: CI / check / Lint")).toHaveLength(1);

      // 3. After main goes green, a newer commit sha("c") after the fix sha("b") breaking Run tests must open a fresh ticket.
      c.gh.runs.unshift(run(932, "success", sha("b"), { createdAt: `${day}T18:40:00Z`, updatedAt: `${day}T18:45:00Z` }));
      await c.service.run();
      c.gh.runs.unshift(run(933, "failure", sha("c"), { createdAt: `${day}T19:00:00Z`, updatedAt: `${day}T19:10:00Z` }));
      c.gh.jobs[933] = [job("check", [["Run tests", "failure"]])];
      await c.service.run();
      expect((await c.failingTickets()).filter((t) => t.title.endsWith("Run tests"))).toHaveLength(3);
    });

    it("still opens a new ticket when an unmerged done ticket exists but main has not moved past the failing commit, or the failing run started after the close", async () => {
      ctx = await setup({ now: dayNow });
      const c = ctx;
      const doneCol = (await c.work.board(c.project.id)).columns.at(-1)!.id;
      await c.db.insert(tickets).values({
        companyId: c.company.id,
        projectId: c.project.id,
        title: "Main's CI is failing: CI / check / Run tests",
        systemState: "done",
        outcome: "completed",
        columnId: doneCol,
        stateChangedAt: new Date(`${day}T18:45:00Z`),
      });
      // Main is still at sha("a"): no newer commit on main.
      c.gh.branchHead = sha("a");
      c.gh.runs = [run(940, "failure", sha("a"), { createdAt: `${day}T17:47:09Z`, updatedAt: `${day}T18:55:00Z` })];
      c.gh.jobs[940] = [job("check", [["Run tests", "failure"]])];
      await c.service.run();
      expect(await c.failingTickets()).toHaveLength(2);

      // Even if main moved on, a scheduled run started AFTER the done ticket closed must still open a ticket.
      c.gh.runs.unshift(run(941, "success", sha("b"), { createdAt: `${day}T18:56:00Z`, updatedAt: `${day}T18:57:00Z` }));
      await c.service.run();
      c.gh.branchHead = sha("c");
      c.gh.compare[`${sha("a")}...${sha("c")}`] = { status: "ahead", commits: [{ sha: sha("c"), message: "Merge", parents: [sha("a")] }], files: [] };
      c.gh.runs.unshift(run(942, "failure", sha("a"), { event: "schedule", headTimestamp: `${day}T17:31:48Z`, createdAt: `${day}T19:00:00Z`, updatedAt: `${day}T19:10:00Z` }));
      c.gh.jobs[942] = [job("check", [["Run tests", "failure"]])];
      await c.service.run();
      expect(await c.failingTickets()).toHaveLength(3);
    });
  });

  describe("BOS-4159: Release and Publish images routing, waiting-ticket alerts, step-only logs, cancelled Release record, and Publish preflight", () => {
    const day = daysFromToday(0);
    const earlierDay = daysFromToday(-15);
    const run12Log = [
      `${day}T10:15:01.1000000Z ##[group]Run check-workflows`,
      `${day}T10:15:01.1010000Z echo "::error title=Main's workflow files changed during this run::$(tr '\\n' ' ' < "$RUNNER_TEMP/err" | cut -c1-600) Nothing was tagged."`,
      `${day}T10:15:01.1020000Z shell: /usr/bin/bash -e {0}`,
      `${day}T10:15:01.1030000Z ##[endgroup]`,
      `${day}T10:15:02.0000000Z workflows match`,
      `${day}T10:25:10.0500000Z ##[group]Run cosign sign-blob`,
      `${day}T10:25:10.0510000Z cosign sign-blob --yes release.json`,
      `${day}T10:25:10.0520000Z shell: /usr/bin/bash -e {0}`,
      `${day}T10:25:10.0530000Z ##[endgroup]`,
      `${day}T10:25:11.1234567Z Generating ephemeral keys...`,
      `${day}T10:29:00.5000000Z Error: signing release.json: Post "https://rekor.sigstore.dev/api/v1/log/entries": POST https://rekor.sigstore.dev/api/v1/log/entries giving up after 4 attempt(s)`,
      `${day}T10:29:00.5010000Z main.go:74: error during command execution: signing release.json: Post "https://rekor.sigstore.dev/api/v1/log/entries": POST https://rekor.sigstore.dev/api/v1/log/entries giving up after 4 attempt(s)`,
      `${day}T10:29:00.5050000Z ##[error]Process completed with exit code 1.`,
      `${day}T10:29:01.1000000Z Post job cleanup.`,
      `${day}T10:29:01.2000000Z [command]/usr/bin/git config --local --unset includeif.gitdir:/github/workspace/.git.path`,
      `${day}T10:29:02.0000000Z Cleaning up orphan processes`,
      `${day}T10:29:02.1000000Z warning: Node.js 20 is deprecated.`,
    ].join("\n");

    it("routes a failed Release or Publish images run (run #12 shape) to the Release Manager (or CEO when none), not main's newest merger", async () => {
      ctx = await setup();
      const c = ctx;
      const head = sha("4");
      // Unrelated developer merged main's head commit (Penfold on BOS-4143).
      await c.db.insert(tickets).values({
        companyId: c.company.id,
        projectId: c.project.id,
        title: "Runner-update wait banner",
        systemState: "done",
        assigneeAgentId: c.dev.id,
        mergeCommit: head,
      });
      const [rm] = await c.db.insert(agents).values({
        companyId: c.company.id,
        name: "Brian - Release Manager",
        role: "worker",
        agentKind: "claude",
        template: "release-manager",
      }).returning();

      c.gh.runs = [
        run(48761067105, "failure", head, {
          runNumber: 12,
          name: "Release",
          event: "workflow_dispatch",
          path: ".github/workflows/release.yml",
          createdAt: `${day}T10:10:15Z`,
          updatedAt: `${day}T10:29:05Z`,
        }),
        run(48750000001, "failure", head, {
          runNumber: 88,
          name: "Publish images",
          event: "workflow_run",
          path: ".github/workflows/publish.yml",
          createdAt: `${day}T07:58:00Z`,
          updatedAt: `${day}T08:05:00Z`,
        }),
      ];
      c.gh.jobs[48761067105] = [{
        id: 149905521957,
        name: "release",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/leon/site/actions/runs/48761067105/job/149905521957",
        steps: [
          { number: 1, name: "Check workflow files", status: "completed", conclusion: "success", startedAt: `${day}T10:15:01Z`, completedAt: `${day}T10:15:02Z` },
          { number: 13, name: "Write release.json from what the registries now hold, and sign it", status: "completed", conclusion: "failure", startedAt: `${day}T10:25:10Z`, completedAt: `${day}T10:29:00Z` },
        ],
      }];
      c.gh.jobs[48750000001] = [job("build-and-push", [["Sign image", "failure"]])];
      c.gh.log = run12Log;

      await c.service.run();
      const made = await c.failingTickets();
      expect(made).toHaveLength(2);
      const releaseTicket = made.find((t) => t.title.includes("Release"))!;
      const publishTicket = made.find((t) => t.title.includes("Publish images"))!;
      expect(releaseTicket.assigneeAgentId).toBe(rm!.id);
      expect(releaseTicket.assigneeAgentId).not.toBe(c.dev.id);
      expect(publishTicket.assigneeAgentId).toBe(rm!.id);
      expect(publishTicket.assigneeAgentId).not.toBe(c.dev.id);

      // Criterion 3: error lines are the failing step's own lines, not earlier steps or post-job cleanup tail.
      expect(releaseTicket.body).toContain("giving up after 4 attempt(s)");
      expect(releaseTicket.body).not.toContain("Main's workflow files changed");
      expect(releaseTicket.body).not.toContain("git config --local --unset");
      expect(releaseTicket.body).not.toContain("Cleaning up orphan processes");
      expect(releaseTicket.body).not.toContain("… end of the log:");
    });

    it("falls back to the CEO (never main's newest merger) for Release failures when the company has no Release Manager", async () => {
      ctx = await setup();
      const c = ctx;
      const head = sha("5");
      await c.db.insert(tickets).values({
        companyId: c.company.id,
        projectId: c.project.id,
        title: "Unrelated merge",
        systemState: "done",
        assigneeAgentId: c.dev.id,
        mergeCommit: head,
      });
      c.gh.runs = [run(901, "failure", head, { runNumber: 12, name: "Release", event: "workflow_dispatch", path: ".github/workflows/release.yml" })];
      c.gh.jobs[901] = [job("release", [["Write release.json from what the registries now hold, and sign it", "failure"]])];
      c.gh.log = run12Log;

      await c.service.run();
      const made = await c.failingTickets();
      expect(made).toHaveLength(1);
      expect(made[0]!.assigneeAgentId).toBe(c.ceo.id);
      expect(made[0]!.assigneeAgentId).not.toBe(c.dev.id);
      // Boundary fallback (no startedAt/completedAt on step) still isolates the failing step's own lines.
      expect(made[0]!.body).toContain("giving up after 4 attempt(s)");
      expect(made[0]!.body).not.toContain("Main's workflow files changed");
      expect(made[0]!.body).not.toContain("Cleaning up orphan processes");
    });

    it("replays BOS-4137 and run #12: posts failing step, error lines and run link onto the ticket blocked on the Release card and wakes its assignee", async () => {
      ctx = await setup();
      const c = ctx;
      const [zebedee] = await c.db.insert(agents).values({
        companyId: c.company.id,
        name: "Zebedee - Infrastructure Engineer",
        role: "worker",
        agentKind: "claude",
      }).returning();
      const [rm] = await c.db.insert(agents).values({
        companyId: c.company.id,
        name: "Brian - Release Manager",
        role: "worker",
        agentKind: "claude",
        template: "release-manager",
      }).returning();
      const [bos4137] = await c.db.insert(tickets).values({
        companyId: c.company.id,
        projectId: c.project.id,
        title: "Urgent: website one-command install fails (404)",
        systemState: "in_progress",
        assigneeAgentId: zebedee!.id,
      }).returning();
      await c.decisions.raise({
        companyId: c.company.id,
        agentId: zebedee!.id,
        question: "Start Release for 0.1.0-beta.5 on GitHub so install-images.sh is published?",
        options: ["Done, Release started", "Not now"],
        recommended: "Done, Release started",
        blocksTicketId: bos4137!.id,
        steps: ["Open https://github.com/leon/site/actions/workflows/release.yml → Run workflow, branch main, version 0.1.0-beta.5"],
        ownerMustDo: true,
      });

      c.gh.runs = [
        run(48761067105, "failure", sha("4"), {
          runNumber: 12,
          name: "Release",
          event: "workflow_dispatch",
          path: ".github/workflows/release.yml",
          createdAt: `${day}T10:10:15Z`,
          updatedAt: `${day}T10:29:05Z`,
        }),
      ];
      c.gh.jobs[48761067105] = [{
        id: 149905521957,
        name: "release",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/leon/site/actions/runs/48761067105/job/149905521957",
        steps: [
          { number: 13, name: "Write release.json from what the registries now hold, and sign it", status: "completed", conclusion: "failure", startedAt: `${day}T10:25:10Z`, completedAt: `${day}T10:29:00Z` },
        ],
      }];
      c.gh.log = run12Log;

      await c.service.run();
      const notes = await c.notesOn(bos4137!.id);
      expect(notes.some((n) => n.includes("Write release.json from what the registries now hold, and sign it") && n.includes("giving up after 4 attempt(s)") && n.includes("actions/runs/48761067105"))).toBe(true);
      expect(c.woken.some((w) => w.agentId === zebedee!.id && w.ticketId === bos4137!.id)).toBe(true);
      // And the main-CI ticket itself went to the Release Manager.
      const made = await c.failingTickets();
      expect(made).toHaveLength(1);
      expect(made[0]!.assigneeAgentId).toBe(rm!.id);
    });

    it("records one line (run number, time, version, commit) for a cancelled Release run (#5 shape) on the waiting ticket or release owner's queue", async () => {
      ctx = await setup();
      const c = ctx;
      const [rm] = await c.db.insert(agents).values({
        companyId: c.company.id,
        name: "Brian - Release Manager",
        role: "worker",
        agentKind: "claude",
        template: "release-manager",
      }).returning();

      // Case 1: no press ticket open -> lands on the Release Manager's queue (even if superseded by a newer run).
      const commit5 = sha("a");
      c.gh.runs = [
        run(506, "success", sha("b"), { runNumber: 6, name: "Release", event: "workflow_dispatch", path: ".github/workflows/release.yml", createdAt: `${earlierDay}T12:00:00Z`, updatedAt: `${earlierDay}T12:10:00Z` }),
        run(505, "cancelled", commit5, { runNumber: 5, displayTitle: "Release 0.1.0-beta.3", name: "Release", event: "workflow_dispatch", path: ".github/workflows/release.yml", createdAt: `${earlierDay}T11:00:00Z`, updatedAt: `${earlierDay}T11:05:00Z` }),
      ];
      c.gh.jobs[505] = [{ ...job("release", [["Prepare", "cancelled"]]), conclusion: "cancelled" }];
      c.gh.jobs[506] = [job("release", [["Publish", "success"]])];
      // Seed low mark below 505 so both runs are judged on this poll.
      await c.db.insert(settings).values({ key: `main_ci:${c.project.id}`, value: { status: { state: "green", detail: "", at: "" }, open: {}, low: 500, judged: {} } });

      await c.service.run();
      const cancelTickets = (await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((t) => t.title === "Cancelled Release runs");
      expect(cancelTickets).toHaveLength(1);
      expect(cancelTickets[0]!.assigneeAgentId).toBe(rm!.id);
      expect(cancelTickets[0]!.body).toContain("run #5");
      expect(cancelTickets[0]!.body).toContain(`${earlierDay}T11:00:00Z`);
      expect(cancelTickets[0]!.body).toContain("version 0.1.0-beta.3");
      expect(cancelTickets[0]!.body).toContain(`commit ${commit5.slice(0, 8)}`);

      // Case 2: open ticket blocked on a Release press card -> one line posted directly on that ticket.
      const [pressTicket] = await c.db.insert(tickets).values({
        companyId: c.company.id,
        projectId: c.project.id,
        title: "Ship beta.5",
        systemState: "in_progress",
        assigneeAgentId: c.dev.id,
      }).returning();
      await c.decisions.raise({
        companyId: c.company.id,
        agentId: c.dev.id,
        question: "Press Release for 0.1.0-beta.5?",
        options: ["Pressed", "Wait"],
        recommended: "Pressed",
        blocksTicketId: pressTicket!.id,
        steps: ["Open https://github.com/leon/site/actions/workflows/release.yml → Run workflow, version 0.1.0-beta.5"],
        ownerMustDo: true,
      });
      const commit7 = sha("c");
      c.gh.runs.unshift(run(507, "cancelled", commit7, { runNumber: 7, name: "Release", event: "workflow_dispatch", path: ".github/workflows/release.yml", createdAt: `${day}T09:00:00Z`, updatedAt: `${day}T09:02:00Z` }));
      c.gh.jobs[507] = [{ ...job("release", [["Prepare", "cancelled"]]), conclusion: "cancelled" }];

      await c.service.run();
      const notes = await c.notesOn(pressTicket!.id);
      expect(notes.some((n) => n.includes("run #7") && n.includes(`${day}T09:00:00Z`) && n.includes("version 0.1.0-beta.5") && n.includes(`commit ${commit7.slice(0, 8)}`))).toBe(true);
    });

    it("shows the 11 Dec 07:58 Publish images failure and its failing step before a Release card is raised via raise_decision", async () => {
      ctx = await setup();
      const c = ctx;
      const [pressTicket] = await c.db.insert(tickets).values({
        companyId: c.company.id,
        projectId: c.project.id,
        title: "Release beta.5",
        systemState: "in_progress",
        assigneeAgentId: c.dev.id,
      }).returning();
      // 11 Dec 07:58 Publish images failure on main.
      c.gh.runs = [
        run(48750000001, "failure", sha("7"), {
          runNumber: 88,
          name: "Publish images",
          event: "workflow_run",
          path: ".github/workflows/publish.yml",
          createdAt: `${day}T07:58:00Z`,
          updatedAt: `${day}T08:05:00Z`,
        }),
      ];
      c.gh.jobs[48750000001] = [job("build-and-push", [["Sign image", "failure"]])];
      c.gh.log = 'Error: signing image: POST https://rekor.sigstore.dev/api/v1/log/entries giving up after 4 attempt(s)';

      await c.service.run();
      const pubFail = await latestPublishFailure(c.db, c.company.id, c.project.id);
      expect(pubFail).not.toBeNull();
      expect(pubFail!.createdAt).toBe(`${day}T07:58:00Z`);
      expect(pubFail!.failedSteps).toEqual([{ job: "build-and-push", step: "Sign image" }]);

      const base = `127.0.0.1:${(c.app.server.address() as { port: number }).port}`;
      const token = await issueRunToken(c.db, { companyId: c.company.id, agentId: c.dev.id, runId: randomUUID() });
      const client = new Client({ name: "t", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      try {
        const args = {
          question: "Please start Release on GitHub for 0.1.0-beta.5",
          options: ["Done, Release started", "My screen looks different (I'll attach a screenshot)", "Not now"],
          recommended: "Done, Release started",
          recommendedWhy: "the release is ready to start and publishes 0.1.0-beta.5 with install-images.sh so the website command works",
          needsAttachment: ["My screen looks different (I'll attach a screenshot)"],
          blocksTicketId: pressTicket!.id,
          triedFirst: "Checked main is green and images exist; agents cannot trigger GitHub workflow_dispatch.",
          why: "Publishes 0.1.0-beta.5 with install-images.sh so the website command works.",
          minutes: 2,
          ownerMustDo: true,
          steps: [
            `Open https://github.com/leon/site/actions/workflows/release.yml — you should see "leon/site" listed; start the workflow on branch main with version 0.1.0-beta.5 (not yet confirmed; not seen: https://docs.github.com/en/actions/managing-workflow-runs/manually-running-a-workflow, ${daysFromToday(0)})`,
          ],
        };
        // First call without stillNeeded is refused and shows the 07:58 Publish images failure and its failing step.
        const refused = await client.callTool({ name: "raise_decision", arguments: args });
        const refusedText = ((refused as { content: Array<{ text: string }> }).content[0]?.text ?? "");
        expect((refused as { isError?: boolean }).isError).toBe(true);
        expect(refusedText).toContain("Publish images");
        expect(refusedText).toContain(`${day}T07:58:00Z`);
        expect(refusedText).toContain("build-and-push → Sign image");
        expect(await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id))).toHaveLength(0);

        // Calling again with stillNeeded lets the card through while keeping the Publish images warning in the reply.
        const overridden = await client.callTool({ name: "raise_decision", arguments: { ...args, stillNeeded: "Confirmed Rekor is back up; need 0.1.0-beta.5 now." } });
        const overriddenText = ((overridden as { content: Array<{ text: string }> }).content[0]?.text ?? "");
        expect(overriddenText, overriddenText).toContain("Decision ");
        expect(overriddenText).toContain("Publish images warning:");
        expect(overriddenText).toContain("build-and-push → Sign image");
        expect(await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id))).toHaveLength(1);

        // Once a newer Publish images run succeeds on main, raising a Release card goes through cleanly without stillNeeded.
        c.gh.runs.unshift(run(48750000002, "success", sha("8"), {
          runNumber: 89,
          name: "Publish images",
          event: "workflow_run",
          path: ".github/workflows/publish.yml",
          createdAt: `${day}T09:15:00Z`,
          updatedAt: `${day}T09:20:00Z`,
        }));
        await c.service.run();
        expect(await latestPublishFailure(c.db, c.company.id, c.project.id)).toBeNull();
        const allowed = await client.callTool({ name: "raise_decision", arguments: { ...args, question: "Please start Release on GitHub for 0.1.0-beta.6", alsoOpen: "Second release after Publish images turned green" } });
        const allowedText = ((allowed as { content: Array<{ text: string }> }).content[0]?.text ?? "");
        expect(allowedText, allowedText).toContain("Decision ");
        expect(allowedText).not.toContain("Publish images warning:");
        expect(await c.db.select().from(decisions).where(eq(decisions.companyId, c.company.id))).toHaveLength(2);
      } finally {
        await client.close();
      }
    });

    it("stepLogSlice strips earlier step script echoes and post-job cleanup lines", () => {
      const sliced = stepLogSlice(run12Log, { name: "Write release.json from what the registries now hold, and sign it", startedAt: `${day}T10:25:10Z`, completedAt: `${day}T10:29:00Z` });
      expect(sliced.isolated).toBe(true);
      expect(sliced.text).toContain("giving up after 4 attempt(s)");
      expect(sliced.text).not.toContain("Main's workflow files changed");
      expect(sliced.text).not.toContain("Post job cleanup.");
      expect(sliced.text).not.toContain("Cleaning up orphan processes");
    });
  });
});

// BOS-4154: a failed Release or Publish run leaves its failing step and last lines as a commit comment
// (scripts/ci-failure-report.mjs), so the cause survives a deleted run. The comment bodies below have the shape that
// script writes; the secret is built at run time so the source holds no token-shaped string.
describe("failure reports left on the commit (BOS-4154)", () => {
  const fakeToken = ["ghp", "_", "abcdefghijklmnopqrstuvwxyz", "0123456789ABCD"].join("");
  const body = (meta: Record<string, unknown>, lines: string[]) =>
    [`<!-- bossman-ci-failure ${JSON.stringify(meta)} -->`, "**Release** failed at **release** → **Sign release.json** (run 12, attempt 1).", "", "- Run: https://github.com/leon/site/actions/runs/12", "", "Last lines:", "```", ...lines, "```"].join("\n");
  const releaseMeta = { workflow: "Release", job: "release", step: "Sign release.json", runId: 12, attempt: 1 };
  const comment = (id: number, over: Partial<CommitComment> = {}): CommitComment => ({
    id,
    sha: sha("c"),
    author: REPORT_AUTHOR,
    body: body(releaseMeta, ["cosign: error during command execution", "error: Process completed with exit code 1."]),
    url: `https://github.com/leon/site/commit/${sha("c")}#commitcomment-${id}`,
    createdAt: new Date().toISOString(),
    ...over,
  });
  const green = () => [run(50, "success", sha("a"))];

  it("parseFailureReport reads the marker and the lines, and ignores anyone but the workflow's own token", () => {
    const c = comment(1, { body: body(releaseMeta, ["line one", `used ${fakeToken} here`]) });
    const r = parseFailureReport(c)!;
    expect(r).toMatchObject({ workflow: "Release", job: "release", step: "Sign release.json", runId: 12, attempt: 1 });
    expect(r.lines).toEqual(["line one", expect.stringContaining("here")]);
    expect(r.lines.join("\n")).not.toContain(fakeToken);
    expect(parseFailureReport({ ...c, author: "mallory" })).toBeNull();
    expect(parseFailureReport({ ...c, body: "just a comment" })).toBeNull();
    expect(parseFailureReport({ ...c, body: "<!-- bossman-ci-failure {nope} -->\n```\nx\n```" })).toBeNull();
    expect(parseFailureReport({ ...c, body: body({ ...releaseMeta, runId: "x" }, ["a"]) })).toBeNull();
    expect(parseFailureReport({ ...c, body: body({ ...releaseMeta, step: "" }, ["a"]) })).toBeNull();
  });

  it("a run deleted before the watcher read it still gets a ticket, with the failing step and its lines", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = green();
    c.gh.comments = [comment(7)];
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.title).toBe("Main's CI is failing: Release / release / Sign release.json");
    expect(made[0]!.body).toContain("cosign: error during command execution");
    expect(made[0]!.body).toContain("error: Process completed with exit code 1.");
    expect(made[0]!.body).toContain("https://github.com/leon/site/actions/runs/12");
    expect(made[0]!.assigneeAgentId).toBe(c.ceo.id);
    expect(c.woken.some((w) => w.ticketId === made[0]!.id)).toBe(true);
    // The next pass reads only what is newer, and opens nothing more.
    await c.service.run();
    expect(c.gh.commentReads.at(-1)).toBe(7);
    expect(await c.failingTickets()).toHaveLength(1);
  });

  it("the same step failing again in a later deleted run is added to the open ticket, not a second ticket", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = green();
    c.gh.comments = [comment(7)];
    await c.service.run();
    c.gh.comments.push(comment(8, { body: body({ ...releaseMeta, runId: 13 }, ["again"]) }));
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect((await c.notesOn(made[0]!.id)).some((n) => n.includes("actions/runs/13") && n.includes("Sign release.json"))).toBe(true);
  });

  it("a comment from someone else, or an old one, opens nothing", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = green();
    c.gh.comments = [comment(7, { author: "mallory" }), comment(8, { createdAt: new Date(Date.now() - 3 * 24 * 3_600_000).toISOString() })];
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(0);
    await c.service.run();
    expect(c.gh.commentReads.at(-1)).toBe(8);
  });

  it("a run the watcher can read itself gets one ticket, from the run, not a second from its comment", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(12, "failure", sha("c"), { event: "workflow_dispatch", name: "Release" }), ...green()];
    c.gh.jobs[12] = [job("release", [["Set up", "success"], ["Sign release.json", "failure"]])];
    c.gh.log = "cosign: error during command execution";
    c.gh.comments = [comment(7)];
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.body).toContain("Main was at");
  });

  it("a report whose run is still going waits for the run, then is read again", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = [run(12, null, sha("c"), { event: "workflow_dispatch", name: "Release" }), ...green()];
    c.gh.comments = [comment(7)];
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(0);
    // The run is deleted before it is ever read: the next pass uses the comment, which the mark held back.
    c.gh.runs = green();
    await c.service.run();
    expect(c.gh.commentReads.at(-1)).toBe(6);
    expect(await c.failingTickets()).toHaveLength(1);
  });

  // BOS-4159 routing, for a run deleted before it was read (Release #12): the Release Manager, never main's newest merger.
  const merger = async (c: Awaited<ReturnType<typeof setup>>) => {
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: "Unrelated merge", systemState: "done", assigneeAgentId: c.dev.id, mergeCommit: sha("c") });
    const [rm] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Brian - Release Manager", role: "worker", agentKind: "claude", template: "release-manager" }).returning();
    return rm!;
  };

  it("a deleted Release run's report goes to the Release Manager, not to whoever merged the commit", async () => {
    ctx = await setup();
    const c = ctx;
    const rm = await merger(c);
    c.gh.runs = green();
    c.gh.comments = [comment(7)];
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(1);
    expect(made[0]!.assigneeAgentId).toBe(rm.id);
    expect(made[0]!.assigneeAgentId).not.toBe(c.dev.id);
    expect(made[0]!.body).toContain("Unrelated merge");
  });

  it("a deleted Publish images run's report goes to the Release Manager too; a deleted CI report still goes to the merger", async () => {
    ctx = await setup();
    const c = ctx;
    const rm = await merger(c);
    c.gh.runs = green();
    c.gh.comments = [
      comment(7, { body: body({ workflow: "Publish images", job: "build", step: "Build and push", runId: 21, attempt: 1 }, ["denied: requested access to the resource is denied"]) }),
      comment(8, { body: body({ workflow: "CI", job: "test", step: "Run tests", runId: 22, attempt: 1 }, ["FAIL a.test.ts"]) }),
    ];
    await c.service.run();
    const made = await c.failingTickets();
    expect(made).toHaveLength(2);
    expect(made.find((t) => t.title.includes("Publish images"))!.assigneeAgentId).toBe(rm.id);
    expect(made.find((t) => t.title.includes("Run tests"))!.assigneeAgentId).toBe(c.dev.id);
  });

  it("a deleted Release run's failing step and lines are posted on the ticket waiting on the Release press card, and its assignee is woken", async () => {
    ctx = await setup();
    const c = ctx;
    await merger(c);
    const [waiter] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Zebedee - Infrastructure Engineer", role: "worker", agentKind: "claude" }).returning();
    const [pressTicket] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: "Urgent: website install fails", systemState: "in_progress", assigneeAgentId: waiter!.id }).returning();
    await c.decisions.raise({
      companyId: c.company.id,
      agentId: waiter!.id,
      question: "Start Release for 0.1.0-beta.5 on GitHub so install-images.sh is published?",
      options: ["Done, Release started", "Not now"],
      recommended: "Done, Release started",
      blocksTicketId: pressTicket!.id,
      steps: ["Open https://github.com/leon/site/actions/workflows/release.yml → Run workflow, branch main, version 0.1.0-beta.5"],
      ownerMustDo: true,
    });
    c.gh.runs = green();
    c.gh.comments = [comment(7)];
    await c.service.run();
    const notes = await c.notesOn(pressTicket!.id);
    expect(notes.some((n) => n.includes("Sign release.json") && n.includes("cosign: error during command execution") && n.includes("actions/runs/12"))).toBe(true);
    expect(c.woken.some((w) => w.agentId === waiter!.id && w.ticketId === pressTicket!.id)).toBe(true);
    // The main-CI ticket it opened is not also told.
    const made = await c.failingTickets();
    expect(await c.notesOn(made[0]!.id)).not.toContainEqual(expect.stringContaining("failed on main"));
  });

  it("a manual Release run the watcher judged itself (read through the quiet-workflow path) is not opened again from its comment, even once its ticket is done", async () => {
    ctx = await setup();
    const c = ctx;
    c.gh.runs = green();
    // First pass: no mark yet, so the manual Release run is read through quietWorkflowRuns and judged by the watcher.
    // Id 60: above the newest listed run (50), so the pass keeps its "judged" mark (it forgets those below the oldest listed run).
    c.gh.quiet = [run(60, "failure", sha("c"), { event: "workflow_dispatch", name: "Release", path: ".github/workflows/release.yml" })];
    c.gh.jobs[60] = [job("release", [["Set up", "success"], ["Sign release.json", "failure"]])];
    c.gh.log = "cosign: error during command execution";
    await c.service.run();
    const [first] = await c.failingTickets();
    expect(first!.body).toContain("Main was at");
    // BOS-4148: enough of each workflow's runs that rehearsals can't crowd out the last real Release.
    expect(c.gh.quietAsked).toBe(100);
    // Its ticket is finished; then the run's own comment is read. The run is already judged, so nothing new opens.
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, first!.id));
    c.gh.comments = [comment(7, { body: body({ ...releaseMeta, runId: 60 }, ["cosign: error during command execution"]) })];
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(1);
  });

  it("a comment that can't be read doesn't stop the runs being read", async () => {
    ctx = await setup();
    const c = ctx;
    failedRun(c, 60, sha("d"));
    c.gh.commentsError = new GitHostError(403, "Resource not accessible by personal access token");
    await c.service.run();
    expect(await c.failingTickets()).toHaveLength(1);
  });
});
