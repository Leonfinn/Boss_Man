// BOS-4243: a project's "GitHub CI" setting (every_merge, before_release, off). With either of the last two the merge gate
// pushes no bossman-ci/* branch and waits on nothing from GitHub, pre-review GitHub CI starts nothing and holds nothing,
// and a refused or locked GitHub account stops neither. The default (every_merge) is covered by the unedited
// merge-ci-gate, merge-train-ci and ci-preflight tests. A fake GitHub here answers every request with the account-locked
// refusal and counts the requests: a project on the new settings must make none.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { MergeResult, RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { GITHUB_CI_LABELS, GITHUB_CI_MODES, fullCheckAtGate, fullCheckAtGateOn, githubCiMode, gatesMerges, githubCiNotUsedLine, runsBeforeReview } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, checkResults, companies, decisions, notifications, projects, runners, settings, tickets, wakes } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY } from "../src/services/check-queue.js";
import { PREFLIGHT_DEFERRED_KIND, PREFLIGHT_KIND, PREFLIGHT_NA_KIND, PREFLIGHT_STARTED_KIND, PREFLIGHT_WAITING_KIND, ciPreflightService } from "../src/services/ci-preflight.js";
import { preflightContext } from "../src/services/ci-preflight-context.js";
import { ensurePauseHold, pendingPreflight } from "../src/services/review-holds.js";
import { reviewHolds } from "../src/db/schema.js";
import { approveAndWait } from "./helpers.js";
import { CHECK_JOBS, playQueue } from "./helpers/queue-runner.js";
import { signedInOwner } from "./helpers/owner-session.js";

vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "20";
  process.env.BOSSMAN_TURN_WAIT_RECHECK_MS = "600000";
});

describe("the GitHub CI modes (shared words)", () => {
  it("off is the default; only every_merge gates merges and only it and review_only run before review (BOS-4370)", () => {
    expect(GITHUB_CI_MODES).toEqual(["every_merge", "review_only", "before_release", "off"]);
    expect(githubCiMode(undefined)).toBe("off");
    expect(githubCiMode(null)).toBe("off");
    expect(githubCiMode("something from a newer build")).toBe("off");
    expect(GITHUB_CI_MODES.filter((m) => gatesMerges(m))).toEqual(["every_merge"]);
    expect(GITHUB_CI_MODES.filter((m) => runsBeforeReview(m))).toEqual(["every_merge", "review_only"]);
    expect(GITHUB_CI_MODES.filter((m) => fullCheckAtGate(m))).toEqual(["before_release"]);
  });

  it("each mode has a plain label and help, and only the new modes have a 'not used' line", () => {
    for (const m of GITHUB_CI_MODES) {
      expect(GITHUB_CI_LABELS[m].label.length).toBeGreaterThan(2);
      expect(GITHUB_CI_LABELS[m].help.length).toBeGreaterThan(20);
    }
    expect(githubCiNotUsedLine("every_merge")).toBe("");
    expect(githubCiNotUsedLine("before_release")).toBe('GitHub CI was not used for this merge: this project is set to "Before a release only".');
    expect(githubCiNotUsedLine("off")).toBe('GitHub CI was not used for this merge: this project is set to "Off".');
  });
});

describe("the release flow never reads the setting (BOS-4243 criterion 4)", () => {
  // A release needs a green GitHub run on its commit whatever a project chose: the pick script and the release workflows
  // must not name the setting, so no value of it can switch the rule off. scripts/release-pick.test.sh (a commit with red
  // CI is refused) runs with this branch's check, since it names a changed file.
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const files = ["scripts/release-pick.sh", ".github/workflows/publish.yml", ".github/workflows/release.yml", ".github/workflows/ci.yml", "apps/server/src/services/release-watch.ts", "apps/server/src/services/release-window.ts"];
  it.each(files)("%s does not name the GitHub CI setting", (file) => {
    const text = readFileSync(join(root, file), "utf8");
    expect(text).not.toMatch(/github_ci|githubCi|GITHUB_CI_MODES|gatesMerges|runsBeforeReview|before_release/);
  });

  it("the pick script still refuses a commit with no green CI run", () => {
    const text = readFileSync(join(root, "scripts/release-pick.sh"), "utf8");
    expect(text).toContain("main CI has not passed");
  });
});

// ---- the merge gate, through the whole app ----

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const MAIN = "a".repeat(40);
const MERGE = "e".repeat(40);
const TREE = "f".repeat(40);
const FINAL = "c".repeat(40);

async function setup(githubCi: "every_merge" | "review_only" | "before_release" | "off", opts: { risk?: "low" | "high" } = {}) {
  // The refused account: any request to GitHub gets 403 and is counted. A project that does not use GitHub makes none.
  const githubCalls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    githubCalls.push(String(input));
    return new Response(JSON.stringify({ message: "Your account is suspended" }), { status: 403, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch, ciTiming: { pollMs: 10, graceMs: 60, ceilingMs: 3_000, retryMs: 5 } });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const patched = await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example-org/site.git", verifyCommand: "pnpm test", deepVerifyCommand: "pnpm test:full", githubCi });
  expect(patched.statusCode).toBe(200);
  const { secret } = (await req("POST", "/api/secrets", { name: "GitHub", kind: "generic", value: "made-up-token-value" })).json();
  await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
  const { secret: ciSecret } = (await req("POST", "/api/secrets", { name: "GitHub CI", kind: "generic", value: "made-up-ci-token-value" })).json();
  await req("POST", `/api/secrets/${ciSecret.id}/grants`, { companyId: company.id, envName: "GIT_CI_TOKEN" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  const queue = playQueue(built.checks, reg.runnerId, () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }));
  const reply = (c: { requestId: string }, data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data }));
  built.runners.connect(
    reg.runnerId,
    (c) => {
      sent.push(c);
      if (c.type === "check.run") queue.run(c);
      if (c.type === "workspace.diff") reply(c, { baseCommit: MAIN, head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "", truncated: false });
      if (c.type === "workspace.carried") reply(c, { carried: [] });
      if (c.type === "workspace.migrations") reply(c, { needed: false, reason: "No other branch uses this ticket's migration numbers." });
      if (c.type === "workspace.merge") {
        if (c.phase === "prepare") reply(c, { status: "prepared", commit: MERGE, tree: TREE, targetSha: MAIN });
        else if (c.phase === "publish") reply(c, { status: "published", branch: `bossman-ci/${c.ticketId}`, commit: c.commit, hasWorkflows: true });
        else if (c.phase === "unpublish") reply(c, { status: "unpublished", branch: `bossman-ci/${c.ticketId}` });
        else reply(c, { status: "merged", commit: FINAL, ...(c.phase === "finish" ? { checked: { sha: MERGE, tree: TREE, ms: 0 } } : {}) });
      }
      return true;
    },
    ["carried-check", "ci-publish", CHECK_JOBS],
  );
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
  await db.update(tickets).set({ branch: `bossman/${ticket.id}`, risk: opts.risk ?? "low" }).where(eq(tickets.id, ticket.id));
  await db.delete(wakes);
  const merges = () => sent.filter((c): c is Extract<RunnerCommand, { type: "workspace.merge" }> => c.type === "workspace.merge").map((c) => c.phase ?? "plain");
  const checkCommands = () => sent.filter((c): c is Extract<RunnerCommand, { type: "check.run" }> => c.type === "check.run").map((c) => c.command);
  const events = async () => (await db.select({ kind: activity.kind, summary: activity.summary }).from(activity).where(eq(activity.ticketId, ticket.id))).filter((e) => e.kind === "merge_ci").map((e) => e.summary);
  return { ...built, db, close: async () => (queue.stop(), await close()), req, company, worker, project, ticket, sent, githubCalls, merges, checkCommands, events };
}

describe("the merge gate with the project's GitHub CI setting (BOS-4243)", () => {
  it("before a release only: a ticket whose full check passed merges with no push and no GitHub request, and the ticket says why", async () => {
    const c = (ctx = await setup("before_release"));
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "merged" });
    // No publish step: nothing went to a bossman-ci branch, and GitHub was not asked a thing (it would have said 403).
    expect(c.merges()).toEqual(["prepare", "finish"]);
    expect(c.githubCalls).toEqual([]);
    expect(await c.db.select().from(checkResults).where(and(eq(checkResults.ticketId, c.ticket.id), eq(checkResults.kind, "ci")))).toEqual([]);
    // No second-account card and no other card.
    expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
    // The ticket page: an activity line, and the landing text the page prints.
    expect((await c.events()).some((e) => e.startsWith('GitHub CI was not used for this merge: this project is set to "Before a release only".'))).toBe(true);
    expect(res.message).toContain('GitHub CI was not used for this merge: this project is set to "Before a release only".');
    // The full check runs for this low-risk ticket: the project's check, then its deeper one.
    expect(c.checkCommands().join(" ")).toContain("pnpm test && pnpm test:full");
  });

  it("off: merges with no push and no GitHub request, and the risk tier decides the check (no deeper check for low risk)", async () => {
    const c = (ctx = await setup("off"));
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "merged" });
    expect(c.merges()).toEqual(["prepare", "finish"]);
    expect(c.githubCalls).toEqual([]);
    expect(res.message).toContain('GitHub CI was not used for this merge: this project is set to "Off".');
    expect(c.checkCommands().join(" ")).not.toContain("pnpm test:full");
    expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
  });

  it("only before review (BOS-4370): the merge pushes no copy and asks GitHub nothing, and the ticket says it was not used", async () => {
    const c = (ctx = await setup("review_only"));
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "merged" });
    expect(c.merges()).toEqual(["prepare", "finish"]);
    expect(c.githubCalls).toEqual([]);
    expect(res.message).toContain('GitHub CI was not used for this merge: this project is set to "Only before review of CI and image changes".');
    expect(c.checkCommands().join(" ")).not.toContain("pnpm test:full");
  });

  // BOS-4389: the setting is hidden once the project's repo is on another host, so a stored "before a release only" must stop forcing the full check.
  it("a project moved to Gitea keeps its stored 'before a release only' but is not forced into the full check, and the ticket carries no GitHub line", async () => {
    const c = (ctx = await setup("before_release"));
    await c.db.update(projects).set({ gitHost: "gitea", gitApiBase: "https://git.example.com/api/v1", repoUrl: "https://git.example.com/example-org/site.git" }).where(eq(projects.id, c.project.id));
    expect(fullCheckAtGateOn("gitea", "before_release")).toBe(false);
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "merged" });
    expect(c.githubCalls).toEqual([]);
    // A low-risk ticket gets the project's usual check only, as on any project not on this setting.
    expect(c.checkCommands().join(" ")).not.toContain("pnpm test:full");
    expect(res.message).not.toContain("GitHub CI was not used");
  });

  // The control: the same refused account on a project left at "every merge" does stop the merge (the failure these settings remove).
  it("every merge (the default) still asks GitHub first, is stopped by the refused account, and carries no 'not used' line", async () => {
    const c = (ctx = await setup("every_merge"));
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "check_stuck" });
    expect(c.githubCalls.length).toBeGreaterThan(0);
    expect(c.merges()).not.toContain("finish");
    expect((await c.events()).some((e) => e.startsWith("GitHub CI was not used"))).toBe(false);
  });

  it("the ticket's read line for CI says GitHub is not used, instead of promising a merge copy", async () => {
    const c = (ctx = await setup("before_release"));
    const line = await c.review.branchChecksLine(c.ticket.id, c.company.id);
    expect(line).toBe('GitHub CI is not used for this project (set to "Before a release only"): Boss Man pushes no merge copy, so there is no CI run on this ticket.');
    expect(c.githubCalls).toEqual([]);
  });

  it.each([
    { home: true, promised: true },
    { home: false, promised: false },
  ])("'only before review' promises a GitHub run only in the first company on the server (home: $home) (BOS-4370)", async ({ home, promised }) => {
    const c = (ctx = await setup("every_merge"));
    if (!home) await c.db.insert(companies).values({ name: "Older Co", createdAt: new Date(Date.now() - 86_400_000) });
    await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: "review_only" });
    const note = (await c.db.select().from(notifications)).find((n) => n.title.includes('is now "Only before review of CI and image changes"'))!;
    expect(note.body!.includes("still gets a GitHub run before review")).toBe(promised);
    expect(note.body).toContain('To go back, choose "Every merge"');
    const line = await c.review.branchChecksLine(c.ticket.id, c.company.id);
    expect(line?.startsWith("GitHub CI is not used for this project") ?? false).toBe(!promised);
  });

  it.each([
    { from: "off", to: "review_only", home: true, back: "Off", says: "now gets a GitHub run before review" },
    { from: "review_only", to: "off", home: true, back: "Only before review of CI and image changes", says: "no longer gets a GitHub run before review" },
    { from: "before_release", to: "review_only", home: true, back: "Before a release only", says: "The usual check for each ticket's risk decides instead" },
    { from: "off", to: "before_release", home: true, back: "Off", says: "Every merge now runs the project's full check" },
    { from: "off", to: "review_only", home: false, back: "Off", says: "The usual check for each ticket's risk still decides" },
  ] as const)("the note for $from to $to (first company: $home) is worded from where the project came from", async ({ from, to, home, back, says }) => {
    const c = (ctx = await setup(from));
    if (!home) await c.db.insert(companies).values({ name: "Older Co", createdAt: new Date(Date.now() - 86_400_000) });
    // Setup's own change from the new project's starting value may have sent a note.
    await c.db.delete(notifications);
    await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: to });
    const [note] =(await c.db.select().from(notifications)).filter((n) => /GitHub CI for Site is now/.test(n.title));
    expect(note!.body).toContain("did not wait on GitHub before and still don't");
    expect(note!.body).not.toContain("no longer wait");
    expect(note!.body).toContain(says);
    expect(note!.body).toContain(`To go back, choose "${back}" under "GitHub CI"`);
    if (!home) expect(note!.body).not.toContain("before review");
  });

  it("changing the setting through the API saves it, rejects an unknown value, closes the project's GitHub CI cards and tells the owner once", async () => {
    const c = (ctx = await setup("every_merge"));
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    await c.db.insert(decisions).values({ companyId: co!.id, kind: "approval", question: "GitHub CI: the token can't read runs", options: ["Check again"], recommendedOption: "Check again", tier: "owner", status: "open", dedupeKey: `ci-access:${c.project.id}` });
    expect((await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: "sometimes" })).statusCode).toBe(400);
    const res = await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: "off" });
    expect(res.json()).toMatchObject({ githubCi: "off" });
    expect(await c.db.select().from(decisions).where(and(eq(decisions.dedupeKey, `ci-access:${c.project.id}`), eq(decisions.status, "open")))).toEqual([]);
    const note = (await c.db.select().from(notifications)).filter((n) => /GitHub CI for Site is now "Off"/.test(n.title));
    expect(note).toHaveLength(1);
    expect(note[0]!.body).toContain("a refused or locked GitHub account stops nothing here");
    expect(note[0]!.body).toContain("Docker image builds");
    // The same value again is not a change: no second note.
    await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: "off" });
    expect((await c.db.select().from(notifications)).filter((n) => /GitHub CI for Site is now/.test(n.title))).toHaveLength(1);
    // Going back to every merge is quiet: the next merge simply waits for GitHub again.
    await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: "every_merge" });
    expect((await c.req("GET", `/api/companies/${c.company.id}/projects`)).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: c.project.id, githubCi: "every_merge" })]));
  });
});

// ---- GitHub CI before review (ci-preflight) ----

const shared = openPglite();
afterAll(async () => (await shared).close());

const FAST = { pollMs: 5, graceMs: 50, ceilingMs: 2000, retryMs: 1 };
const cfg = { kind: "github" as const, apiBase: "https://api.example.com", owner: "example-org", repo: "example-repo" };
const imageChange = { path: "apps/runner/Dockerfile", added: 1, removed: 0 };
const diff = (head: string): WorkspaceDiff => ({ baseCommit: "b", head, tree: `tree-${head}`, commits: [{ sha: head, subject: "x" }], files: [imageChange], diff: "", truncated: false });

/**
 * A preflight service whose context is the real one app.ts gives (preflightContext, ci-preflight-context.ts) over a fake runner:
 * a project that does not use GitHub CI gets null, any other gets a context whose publish is counted.
 */
async function preflight(githubCi: string) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev", githubCi, repoUrl: "https://github.com/example-org/example-repo.git", gitHost: "github", gitApiBase: "https://api.example.com" } as never).returning();
  await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude" } as never).returning();
  const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: 1, assigneeAgentId: a!.id, systemState: "in_progress" } as never).returning();
  await db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId: t!.id, kind: "pre_review", scope: "quick", commit: "headcommit1", tree: "tree-headcommit1", state: "passed" });
  const publish = vi.fn(async (commit: string): Promise<MergeResult> => ({ status: "published", branch: `bossman-ci/${t!.id}`, commit, hasWorkflows: true }));
  const wakes: Array<{ note: string; reason: string }> = [];
  const settled: string[] = [];
  const released: string[] = [];
  // The runner: it can push for CI, and answers each phase of the merge command; a "publish" is what pushes a bossman-ci branch.
  const fakeRunners = {
    can: () => true,
    request: async (_runnerId: string, build: (requestId: string) => { phase?: string; commit?: string }) => {
      const c = build("req-1");
      if (c.phase === "prepare") return { status: "prepared", commit: "mergecommit1", tree: "mergetree1", targetSha: "mainhead1" };
      if (c.phase === "publish") return publish(c.commit ?? "");
      return { status: "unpublished" };
    },
  };
  const svc = ciPreflightService(db, {
    hosts: { ciStatus: async () => ({ state: "passed" as const, waiting: [], failed: [] }), failures: async () => [], fileText: async () => null } as never,
    timing: FAST,
    wake: (_agent, w) => void wakes.push(w),
    settleHold: async (ticketId) => (settled.push(ticketId), "none" as const),
    releaseHolds: async (ticketId) => void released.push(ticketId),
    // The real context app.ts uses (minus the home-company check): the setting is read in there, not copied here.
    context: preflightContext({ db, runners: fakeRunners as never, env: async () => ({ GIT_TOKEN: "made-up-token" }), githubCalls: { record: async () => undefined }, scanList: async () => null, scanListIsSet: async () => false, mergeWaitMs: 1000 }),
  });
  return { db, svc, co: co!.id, project: p!.id, ticket: t!.id, agent: a!.id, publish, wakes, settled, released };
}

describe("GitHub CI before review with the project's setting (BOS-4243)", () => {
  it.each(["before_release", "off"])("%s: an image change pushes no bossman-ci branch and the move to review is not held", async (mode) => {
    const s = await preflight(mode);
    // The branch changes an image file, which would start GitHub's run under "every merge".
    const { checkRequestService } = await import("../src/services/check-request.js");
    const requests = checkRequestService(s.db, { diff: async () => diff("headcommit1"), preflight: s.svc });
    await requests.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(s.publish).not.toHaveBeenCalled();
    expect(await s.db.select().from(checkResults).where(and(eq(checkResults.ticketId, s.ticket), eq(checkResults.kind, PREFLIGHT_STARTED_KIND)))).toEqual([]);
    expect(await s.svc.needsHold({ id: s.ticket, companyId: s.co, projectId: s.project }, diff("headcommit1"))).toBe(false);
    // No GitHub hold: nothing in the move to review refers to a GitHub run.
    expect(await requests.reviewRefusal(s.co, s.ticket)).toBeNull();
  });

  it("BOS-4319 carried over: a pre-review push waits for an active rate-limit refusal and records a new one", async () => {
    const s = await preflight("every_merge");
    const calls: string[] = [];
    const recorded: Array<{ repo: string; tokenName?: string; status: number }> = [];
    const refusal = "couldn't push: remote: HTTP 429 too many requests, retry after 30 seconds";
    const runners = { can: () => true, request: async (_id: string, build: (requestId: string) => { phase?: string }) => {
      const phase = build("req-1").phase;
      calls.push(`runner:${phase}`);
      if (phase === "prepare") return { status: "prepared", commit: "mergecommit1", tree: "mergetree1", targetSha: "mainhead1" };
      throw new Error(phase === "publish" ? refusal : "couldn't delete: remote: HTTP 429 too many requests");
    } };
    const gate = { wait: async (repo: string) => (calls.push(`wait:${repo}`), 0), record: async (i: { repo: string; tokenName?: string; status: number }) => (recorded.push(i), null) };
    const context = await preflightContext({ db: s.db, runners: runners as never, env: async () => ({ GIT_TOKEN: "made-up-token" }), githubCalls: { record: async () => undefined }, scanList: async () => null, scanListIsSet: async () => false, mergeWaitMs: 1000, githubRateLimit: gate as never })({ id: s.ticket, companyId: s.co, projectId: s.project });
    await expect(context!.publish("mergecommit1", false)).rejects.toThrow(/429/);
    await expect(context!.unpublish()).rejects.toThrow(/429/);
    // Each call asks the gate first (the wait is for the repository), then runs; both refusals are recorded for that repository.
    expect(calls).toEqual(["wait:example-org/example-repo", "runner:publish", "wait:example-org/example-repo", "runner:unpublish"]);
    expect(recorded.map((r) => [r.repo, r.tokenName, r.status])).toEqual([["example-org/example-repo", "GIT_TOKEN", 429], ["example-org/example-repo", "GIT_TOKEN", 429]]);
  });

  it.each(["every_merge", "review_only"])("%s: the same image change does start GitHub's run (the unedited ci-preflight tests cover the rest)", async (mode) => {
    const s = await preflight(mode);
    const { checkRequestService } = await import("../src/services/check-request.js");
    const requests = checkRequestService(s.db, { diff: async () => diff("headcommit1"), preflight: s.svc });
    await requests.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await vi.waitFor(() => expect(s.publish).toHaveBeenCalledWith("mergecommit1"), { timeout: 5000 });
  });

  it("a ticket held for a pre-review run that will never start is released when the project leaves every merge", async () => {
    const s = await preflight("every_merge");
    // A "waiting" row (the run waits for the quick check) and a "started" row with no result (a run lost to a restart).
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: PREFLIGHT_WAITING_KIND, passed: true, detail: "wake" });
    await s.db.update(projects).set({ githubCi: "before_release" }).where(eq(projects.id, s.project));
    const released = await s.svc.releaseProject(s.project, 'This project\'s GitHub CI setting is "Before a release only".');
    expect(released).toEqual([s.ticket]);
    const na = await s.db.select().from(checkResults).where(and(eq(checkResults.ticketId, s.ticket), eq(checkResults.kind, PREFLIGHT_NA_KIND)));
    expect(na).toEqual([expect.objectContaining({ sha: "headcommit1", passed: true, detail: expect.stringContaining("Before a release only") })]);
    expect(s.settled).toEqual([s.ticket]);
    expect((await s.db.select().from(activity).where(eq(activity.ticketId, s.ticket))).map((r) => r.summary).join("\n")).toContain("will not run on headcomm");
    // Safe to call twice: the ticket already has its answer.
    expect(await s.svc.releaseProject(s.project, "again")).toEqual([]);
    // The sweep that restarts lost runs leaves a released ticket alone.
    await s.svc.recover();
    expect(s.publish).not.toHaveBeenCalled();
    expect(await s.db.select().from(checkResults).where(and(eq(checkResults.ticketId, s.ticket), eq(checkResults.kind, PREFLIGHT_KIND)))).toEqual([]);
  });

  it("a ticket deferred for an open merge-check fix is released when the project leaves every merge", async () => {
    const s = await preflight("every_merge");
    await s.db.update(tickets).set({ systemState: "review", checkHoldAt: new Date() }).where(eq(tickets.id, s.ticket));
    // Held from start() for an open fix: a deferral row with no started or waiting row.
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: PREFLIGHT_DEFERRED_KIND, passed: false, detail: `${s.agent}||fix|${Date.now()}|Waits on BOS-4230` });
    await s.db.update(projects).set({ githubCi: "before_release" }).where(eq(projects.id, s.project));
    expect(await s.svc.releaseProject(s.project, 'This project\'s GitHub CI setting is "Before a release only".')).toEqual([s.ticket]);
    expect(await s.db.select().from(checkResults).where(and(eq(checkResults.ticketId, s.ticket), eq(checkResults.kind, PREFLIGHT_NA_KIND)))).toEqual([expect.objectContaining({ sha: "headcommit1", passed: true })]);
    expect(await s.svc.holdState(s.ticket, "headcommit1")).toEqual({ state: "passed" });
    const now = Date.now();
    expect(await s.svc.retryDeferred(new Date(now + 10 * 24 * 3_600_000))).toEqual({ started: 0 });
    expect(s.publish).not.toHaveBeenCalled();
    expect(await s.svc.releaseProject(s.project, "again")).toEqual([]);
  });

  it("a ticket that already has its answer, or belongs to another project, is not touched", async () => {
    const s = await preflight("every_merge");
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: PREFLIGHT_STARTED_KIND, passed: true, detail: "wake" });
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: PREFLIGHT_KIND, passed: true, detail: "green" });
    expect(await s.svc.releaseProject(s.project, "x")).toEqual([]);
    expect(await s.svc.releaseProject("00000000-0000-0000-0000-000000000000", "x")).toEqual([]);
  });

  it("a released run no longer holds an approved ticket's merge, and the merge is started at once (BOS-3118 sibling path)", async () => {
    const s = await preflight("every_merge");
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: PREFLIGHT_STARTED_KIND, passed: false, detail: "wake" });
    // The merge reads this: a start with no result holds the approval...
    expect(await pendingPreflight(s.db, s.ticket)).toMatchObject({ commit: "headcommit1" });
    expect(await s.svc.releaseProject(s.project, "The project's setting changed.")).toEqual([s.ticket]);
    // ...and the release ends that hold and wakes the held merge.
    expect(await pendingPreflight(s.db, s.ticket)).toBeNull();
    expect(s.released).toEqual([s.ticket]);
  });
});

describe("the project's setting needs a full check command for \"before a release only\" (BOS-4243, adversarial review)", () => {
  it("refuses choosing it with no full check command, and clearing the command while it is chosen, in plain words", async () => {
    const c = (ctx = await setup("every_merge"));
    await c.req("PATCH", `/api/projects/${c.project.id}`, { deepVerifyCommand: null });
    const refused = await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: "before_release" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "no_full_check" });
    expect(refused.json().message).toContain("For high-risk work, also");
    // Nothing was saved, and "off" never needs one.
    expect((await c.db.select().from(projects).where(eq(projects.id, c.project.id)))[0]!.githubCi).toBe("every_merge");
    expect((await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: "off" })).statusCode).toBe(200);
    // With a command set, it is accepted; clearing the command afterwards is refused.
    expect((await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: "before_release", deepVerifyCommand: "pnpm test:full" })).statusCode).toBe(200);
    expect((await c.req("PATCH", `/api/projects/${c.project.id}`, { deepVerifyCommand: null })).statusCode).toBe(409);
    expect((await c.db.select().from(projects).where(eq(projects.id, c.project.id)))[0]!.deepVerifyCommand).toBe("pnpm test:full");
  });

  // BOS-4389 review: the setting is hidden on a Gitea project, so it must not refuse an edit there, and a move back to GitHub must not strand it.
  it.each([
    { switchOn: false, reset: "review_only" },
    { switchOn: true, reset: "every_merge" },
  ])("a Gitea project with a stored 'before a release only' can clear its full check command; moving back to GitHub then resets the setting to $reset (old switch on: $switchOn)", async ({ switchOn, reset }) => {
    const c = (ctx = await setup("before_release"));
    if (switchOn) await c.db.insert(settings).values({ key: "wait_for_ci", value: true });
    const url = `/api/projects/${c.project.id}`;
    const row = async () => (await c.db.select().from(projects).where(eq(projects.id, c.project.id)))[0]!;
    // On GitHub the refusal still stands.
    expect((await c.req("PATCH", url, { deepVerifyCommand: null })).statusCode).toBe(409);
    // Move to Gitea (host given with the address, so no detection call), keeping the stored value.
    expect((await c.req("PATCH", url, { repoUrl: "https://git.example.com/example-org/site.git", gitHost: "gitea", gitApiBase: "https://git.example.com/api/v1" })).statusCode).toBe(200);
    expect((await row()).githubCi).toBe("before_release");
    // The owner cannot see the setting here, so clearing the command is accepted.
    expect((await c.req("PATCH", url, { deepVerifyCommand: null })).statusCode).toBe(200);
    expect((await row()).deepVerifyCommand).toBeNull();
    // Back to GitHub with no full check command: the setting resets rather than leaving a state the next save refuses.
    expect((await c.req("PATCH", url, { repoUrl: "https://github.com/example-org/site.git", gitHost: "github", gitApiBase: "https://api.github.com" })).statusCode).toBe(200);
    expect((await row()).githubCi).toBe(reset);
    // Back on GitHub with a command it is kept, and a move to Gitea and back leaves it alone.
    expect((await c.req("PATCH", url, { githubCi: "before_release", deepVerifyCommand: "pnpm test:full" })).statusCode).toBe(200);
    expect((await c.req("PATCH", url, { gitHost: "gitea" })).statusCode).toBe(200);
    expect((await c.req("PATCH", url, { gitHost: "github" })).statusCode).toBe(200);
    expect((await row()).githubCi).toBe("before_release");
  });

  it("a project that has none (set before this rule) is told at the gate that only its usual check ran", async () => {
    const c = (ctx = await setup("before_release"));
    await c.db.update(projects).set({ deepVerifyCommand: null }).where(eq(projects.id, c.project.id));
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "merged" });
    const said = (await c.events()).find((e) => e.startsWith("GitHub CI was not used"));
    expect(said).toContain("no full check command");
    expect(said).not.toContain("Boss Man's own full check runs instead");
    expect(c.githubCalls).toEqual([]);
  });
});

describe("leaving every merge while GitHub CI is paused (BOS-4238 sibling path)", () => {
  it("ends the pause's date on that project's held merges only, and starts them on the new setting at once", async () => {
    const c = (ctx = await setup("every_merge"));
    // The first merge is stopped by the refused account (every merge asks GitHub); the pause (BOS-4238) then holds it for 6 hours.
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "check_stuck" });
    const later = new Date(Date.now() + 6 * 3_600_000);
    await ensurePauseHold(c.db, c.ticket.id, later, "GitHub CI is paused: test");
    // Another project of the company keeps its pause: only the project that stopped asking GitHub is released.
    const other = (await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "Other" })).json() as { id: string };
    const otherTicket = (await c.req("POST", `/api/projects/${other.id}/tickets`, { title: "Other work", assigneeAgentId: c.worker.id, state: "review" })).json() as { id: string };
    await ensurePauseHold(c.db, otherTicket.id, later, "GitHub CI is paused: test");
    const dateOf = async (ticketId: string) => (await c.db.select().from(reviewHolds).where(and(eq(reviewHolds.ticketId, ticketId), eq(reviewHolds.status, "open"))))[0]?.releaseAt ?? null;
    expect(await dateOf(c.ticket.id)).not.toBeNull();
    expect((await c.req("PATCH", `/api/projects/${c.project.id}`, { githubCi: "off" })).statusCode).toBe(200);
    await vi.waitFor(async () => expect(c.merges()).toContain("finish"), { timeout: 5000 });
    expect(await dateOf(c.ticket.id)).toBeNull();
    expect(await dateOf(otherTicket.id)).not.toBeNull();
  });
});
