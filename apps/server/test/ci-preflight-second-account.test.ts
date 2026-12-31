// BOS-4255: GitHub's CI before review re-runs a cancelled or timed-out run with the second account's token (GIT_CI_TOKEN) alone,
// under the same pause as the merge's (BOS-4238), and never with GIT_TOKEN, the owner's own token. Every refusal wording below is
// MADE UP for the test: GitHub's real wording for a suspended account is not yet confirmed from a real refusal.
import { afterAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { MergeResult, WorkspaceDiff } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, checkResults, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { PREFLIGHT_KIND, PREFLIGHT_NA_KIND, ciPreflightService, preflightTarget } from "../src/services/ci-preflight.js";
import { OWNER_TOKEN_SKIP, publishAndWait, withActionsToken, type CiTarget } from "../src/services/ci-publish.js";
import { activeCiPause, ciPauseGate, pauseCiToken } from "../src/services/ci-token-pause.js";
import type { CiStatus, GitHostConfig, RerunAnswer } from "../src/services/git-hosts.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const FAST = { pollMs: 5, graceMs: 50, ceilingMs: 2000, retryMs: 1 };
const cfg: GitHostConfig = { kind: "github", apiBase: "https://api.example.com", owner: "example-org", repo: "example-repo" };
const OWNER = "owner-token";
const SECOND = "second-token";
const SUSPENDED = { status: 403, said: "Sorry. Your account was suspended." };
const NO_PERMISSION = { status: 403, said: "Resource not accessible by personal access token" };
const wf = { path: "apps/runner/Dockerfile", added: 1, removed: 0 };
const cancelledRun = { name: "check", url: "https://example.com/run/7", runId: 7, id: 7 };
const CANCELLED: CiStatus = { state: "cancelled", failed: [], waiting: [], billing: false, cancelled: [cancelledRun] } as never;
const TIMED_OUT: CiStatus = { state: "timed_out", failed: [], waiting: [], billing: false, timedOut: [{ ...cancelledRun, limitMinutes: 50 }] } as never;
const PASSED: CiStatus = { state: "passed", failed: [], waiting: [], billing: false } as never;

/** A fake GitHub. `refuse` answers the second account's token; the owner's token is accepted, so any call with it is a leak. */
function fakeGitHub(state: CiStatus, refuse: { status: number; said: string } | null) {
  const calls: Array<{ what: string; token: string }> = [];
  let accepted = false;
  const answer = (what: string, token: string): RerunAnswer => {
    calls.push({ what, token });
    if (token === SECOND && refuse) return { ok: false, status: refuse.status, said: refuse.said, why: `GitHub answered ${refuse.status}: ${refuse.said}` };
    accepted = true;
    return { ok: true };
  };
  const reads = vi.fn(async (_c: unknown, _t: string, sha: string) => (sha === "mainhead1" || accepted ? PASSED : state));
  const hosts = {
    ciStatus: reads,
    workflowRuns: async () => [],
    failures: async () => [],
    fileText: async () => null,
    rerunRun: async (_c: unknown, token: string) => answer("rerun", token).ok,
    rerunRunAnswer: async (_c: unknown, token: string) => answer("rerun", token),
    rerunFailedJobs: async (_c: unknown, token: string) => answer("rerun-failed-jobs", token),
  };
  return { hosts, calls, reads, ownerCalls: () => calls.filter((c) => c.token === OWNER) };
}

async function setup(opts: { state: CiStatus; refuse: { status: number; said: string } | null; ciToken?: string | null }) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude" } as never).returning();
  const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: 1, assigneeAgentId: a!.id, systemState: "in_progress" } as never).returning();
  await db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId: t!.id, kind: "pre_review", scope: "quick", commit: "headcommit1", tree: "tree-headcommit1", state: "passed" });
  const gh = fakeGitHub(opts.state, opts.refuse);
  const wakes: Array<{ note: string; reason: string }> = [];
  const publish = vi.fn(async (commit: string): Promise<MergeResult> => ({ status: "published", branch: `bossman-ci/${t!.id}`, commit, hasWorkflows: true }));
  const unpublish = vi.fn(async () => ({ status: "unpublished" }));
  const ciToken = opts.ciToken === undefined ? SECOND : opts.ciToken;
  const svc = ciPreflightService(db, {
    hosts: gh.hosts as never,
    timing: FAST,
    wake: (_agent, w) => void wakes.push(w),
    context: async () => ({
      target: preflightTarget(cfg, { token: OWNER, ...(ciToken ? { ciToken } : {}) }, ciPauseGate(db, co!.id)),
      prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "mergetree1", targetSha: "mainhead1" }),
      publish,
      unpublish,
    }),
  });
  const d: Pick<WorkspaceDiff, "head" | "tree" | "files"> = { head: "headcommit1", tree: "tree-headcommit1", files: [wf] };
  return { svc, db, co: co!.id, agent: a!.id, t: t!, gh, wakes, publish, d };
}
type S = Awaited<ReturnType<typeof setup>>;
const wakeSeen = (s: S) => vi.waitFor(() => expect(s.wakes.length).toBeGreaterThan(0), { timeout: 5000 });
const rows = (s: S) => s.db.select().from(checkResults).where(eq(checkResults.ticketId, s.t.id));

describe("BOS-4255: the pre-review re-run uses the second account's token alone", () => {
  it("a cancelled run, the second account refused as suspended: one call with its token, none with the owner's, paused, skipped not failed", async () => {
    const s = await setup({ state: CANCELLED, refuse: SUSPENDED });
    await s.svc.start(s.t, s.agent, s.d);
    await wakeSeen(s);
    expect(s.gh.calls).toEqual([{ what: "rerun", token: SECOND }]);
    expect(s.gh.ownerCalls()).toEqual([]);
    expect((await activeCiPause(s.db, s.co))?.said).toContain("suspended");
    const r = await rows(s);
    // A skip is a not-applicable row, never a failed result: nothing sends the ticket back.
    expect(r.find((x) => x.kind === PREFLIGHT_KIND)).toBeUndefined();
    expect(r.find((x) => x.kind === PREFLIGHT_NA_KIND)).toMatchObject({ passed: true, sha: "headcommit1" });
    expect(s.wakes[0]!.note).toMatch(/skipped/);
    expect(s.wakes[0]!.note).toMatch(/owner's own token is not used/);
    expect(await s.svc.holdState(s.t.id, "headcommit1")).toEqual({ state: "passed" });
    expect(await s.svc.needsHold(s.t, s.d)).toBe(false);
  });

  it("a timed-out run, the second account refused as suspended: only the failed-jobs re-run is asked, with its token", async () => {
    const s = await setup({ state: TIMED_OUT, refuse: SUSPENDED });
    await s.svc.start(s.t, s.agent, s.d);
    await wakeSeen(s);
    expect(s.gh.calls).toEqual([{ what: "rerun-failed-jobs", token: SECOND }]);
    expect(s.gh.ownerCalls()).toEqual([]);
    expect((await rows(s)).find((x) => x.kind === PREFLIGHT_NA_KIND)).toBeDefined();
  });

  it("no second account's token at all: nothing is asked of GitHub with the owner's token, and the result says why", async () => {
    const s = await setup({ state: CANCELLED, refuse: null, ciToken: null });
    await s.svc.start(s.t, s.agent, s.d);
    await wakeSeen(s);
    expect(s.gh.calls).toEqual([]);
    const result = (await rows(s)).find((x) => x.kind === PREFLIGHT_KIND);
    expect(result).toMatchObject({ passed: false });
    expect(result!.detail).toContain("GIT_CI_TOKEN");
    expect(result!.detail).toContain("so no test failed");
  });

  it("no second account's token, a timed-out run: neither re-run is asked of GitHub", async () => {
    const s = await setup({ state: TIMED_OUT, refuse: null, ciToken: null });
    await s.svc.start(s.t, s.agent, s.d);
    await wakeSeen(s);
    expect(s.gh.calls).toEqual([]);
    expect((await rows(s)).find((x) => x.kind === PREFLIGHT_KIND)!.detail).toContain("GIT_CI_TOKEN");
  });

  it("a permission refusal of the second account's token is not answered with the owner's token either", async () => {
    const s = await setup({ state: CANCELLED, refuse: NO_PERMISSION });
    await s.svc.start(s.t, s.agent, s.d);
    await wakeSeen(s);
    expect(s.gh.calls).toEqual([{ what: "rerun", token: SECOND }]);
    expect(s.gh.ownerCalls()).toEqual([]);
    // Not a suspension: no pause is stored for a missing permission.
    expect(await activeCiPause(s.db, s.co)).toBeNull();
    expect((await rows(s)).find((x) => x.kind === PREFLIGHT_KIND)).toMatchObject({ passed: false });
  });

  it("the second account's token works: the re-run is made with it and the run passes", async () => {
    const s = await setup({ state: CANCELLED, refuse: null });
    await s.svc.start(s.t, s.agent, s.d);
    await wakeSeen(s);
    expect(s.gh.calls).toEqual([{ what: "rerun", token: SECOND }]);
    expect((await rows(s)).find((x) => x.kind === PREFLIGHT_KIND)).toMatchObject({ passed: true });
  });

  it("the pause is already on: nothing is pushed, read or re-run, nothing is held, and the author is told to move on", async () => {
    const s = await setup({ state: CANCELLED, refuse: null });
    await pauseCiToken(s.db, s.co, SUSPENDED);
    const msg = await s.svc.start(s.t, s.agent, s.d);
    expect(msg).toMatch(/skipped/);
    expect(msg).toMatch(/Move the ticket to review as usual/);
    expect(s.publish).not.toHaveBeenCalled();
    expect(s.gh.reads).not.toHaveBeenCalled();
    expect(s.gh.calls).toEqual([]);
    expect(await s.svc.needsHold(s.t, s.d)).toBe(false);
    expect(await s.svc.reviewRefusal(s.t.id, async () => ({ head: "headcommit1", files: [wf] } as never))).toBeNull();
    expect(s.wakes).toEqual([]);
  });
});

describe("BOS-4255: the rule is in withActionsToken, so no caller can forget it", () => {
  const target = (over: Partial<CiTarget>): CiTarget => ({ cfg, token: OWNER, ...over });

  it("ownerTokenNeverWrites with no second token: the call is never made", async () => {
    const used: string[] = [];
    const r = await withActionsToken(target({ ownerTokenNeverWrites: true }), async (t) => (used.push(t), true), Boolean, () => null);
    expect(used).toEqual([]);
    expect(r).toEqual({ skipped: { why: OWNER_TOKEN_SKIP } });
  });

  it("ownerTokenNeverWrites with the second token equal to the owner's: it is the owner's token, so the call is never made", async () => {
    const used: string[] = [];
    const r = await withActionsToken(target({ ownerTokenNeverWrites: true, actionsToken: OWNER }), async (t) => (used.push(t), true), Boolean, () => null);
    expect(used).toEqual([]);
    expect(r.skipped).toBeDefined();
  });

  it("ownerTokenNeverWrites: a refusal this cannot read (no status) ends with the second account's answer, no second call", async () => {
    const used: string[] = [];
    const r = await withActionsToken(target({ ownerTokenNeverWrites: true, actionsToken: SECOND }), async (t) => (used.push(t), false), Boolean, () => null);
    expect(used).toEqual([SECOND]);
    expect(r).toMatchObject({ got: false, secondOnly: true });
  });

  it("the merge gate's and main CI's target (flag off) keeps the fall back to GIT_TOKEN on a permission refusal (BOS-2345)", async () => {
    const used: string[] = [];
    const r = await withActionsToken(target({ actionsToken: SECOND }), async (t) => (used.push(t), t === OWNER), Boolean, () => NO_PERMISSION);
    expect(used).toEqual([SECOND, OWNER]);
    expect(r).toMatchObject({ got: true });
  });

  it("the merge gate's target with no second token still uses GIT_TOKEN", async () => {
    const used: string[] = [];
    await withActionsToken(target({}), async (t) => (used.push(t), true), Boolean, () => null);
    expect(used).toEqual([OWNER]);
  });

  it("publishAndWait on a flagged target with no second token: a cancelled run ends as cancelled with the reason, no re-run asked", async () => {
    const gh = fakeGitHub(CANCELLED, null);
    const outcome = await publishAndWait(
      { hosts: gh.hosts as never, target: preflightTarget(cfg, { token: OWNER }, ciPauseGate((await shared).db, "no-company")), timing: FAST, publish: async (c) => ({ status: "published", branch: "bossman-ci/x", hasWorkflows: true, commit: c }) as never, announce: async () => {} },
      { commit: "merge", tree: "tree", targetSha: "mainhead1" },
      { stopped: false },
    );
    expect(outcome).toMatchObject({ kind: "cancelled", rerunTried: false, skippedWhy: OWNER_TOKEN_SKIP });
    expect(gh.calls).toEqual([]);
  });

  // The wiring app.ts uses: the context file builds the target. A new caller or a later edit of it that drops the flag or the
  // second token would put the owner's token back on a re-run, and only this test sees that (the others build the target here).
  it("the real context (ci-preflight-context.ts) gives the pre-review run the second account's token, the pause and the never-owner flag", async () => {
    const { db } = await shared;
    const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev", repoUrl: "https://github.com/example-org/example-repo", gitHost: "github", gitApiBase: "https://api.example.com", githubCi: "every_merge" } as never).returning();
    await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
    const { preflightContext } = await import("../src/services/ci-preflight-context.js");
    const make = (env: Record<string, string>) => preflightContext({ db, runners: { can: () => true, request: async () => ({}) } as never, env: async () => env, githubCalls: { record: async () => undefined }, scanList: async () => null, scanListIsSet: async () => false, mergeWaitMs: 1000 })({ id: "t1", companyId: co!.id, projectId: p!.id });
    const withSecond = (await make({ GIT_TOKEN: OWNER, GIT_CI_TOKEN: SECOND }))!.target;
    expect(withSecond).toMatchObject({ token: OWNER, actionsToken: SECOND, ownerTokenNeverWrites: true });
    expect(withSecond.pause).toBeDefined();
    // No second token: the flag still stands, so a re-run is skipped, never made with the owner's token.
    const without = (await make({ GIT_TOKEN: OWNER }))!.target;
    expect(without).toMatchObject({ token: OWNER, ownerTokenNeverWrites: true });
    expect(without.actionsToken).toBeUndefined();
    const used: string[] = [];
    const r = await withActionsToken(without, async (t) => (used.push(t), true), Boolean, () => null);
    expect(used).toEqual([]);
    expect(r.skipped).toBeDefined();
  });
});
