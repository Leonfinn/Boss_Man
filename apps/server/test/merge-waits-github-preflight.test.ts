// BOS-3118: no merge starts while the ticket's own GitHub CI before review (ci-preflight) is running. Both push to the one
// bossman-ci/<ticket> branch and ci.yml cancels the older run on a branch, so on 30 Nov BOS-3113's approval pushed the merge
// copy, GitHub cancelled the pre-review run, the pre-review step read that as a failure and sent the ticket back, dropping
// the approval (twice). Here an approval that arrives while that run is going waits in "Passed, held"; the run's end lets
// the merge start. A fake runner prepares one tree and merges it on finish; the test writes the run's rows by hand.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "200";
});
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { checkJobs, checkResults, reviewHolds, reviewRequests, settings, tickets } from "../src/db/schema.js";
import { checkHoldService } from "../src/services/check-hold.js";
import { PREFLIGHT_KIND, PREFLIGHT_STARTED_KIND, ciPreflightService } from "../src/services/ci-preflight.js";
import { GITHUB_WAIT_LABEL, PREFLIGHT_HOLD_MAX_MS, mergeHolds, pendingPreflight } from "../src/services/review-holds.js";

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let app: ReturnType<typeof buildApp> | undefined;
beforeAll(async () => {
  shared = await sharedDatabase();
});
afterEach(async () => {
  // test-lines-ok: lets the last background write settle before the database closes; nothing to poll for
  await new Promise((resolve) => setTimeout(resolve, 50));
});
afterAll(async () => {
  await (await app)?.app.close();
  await shared.close();
});

const HEAD = "c".repeat(40);
const DIFF: WorkspaceDiff = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/src/a.ts b/src/a.ts", truncated: false };
const PREP = { status: "prepared", commit: "f".repeat(40), tree: "9".repeat(40), targetSha: "1".repeat(40), branchSha: HEAD };

async function setup() {
  await shared.reset();
  const { db } = shared;
  const built = await (app ??= buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" }));
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const ceo = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Chief" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example-org/customer-app.git", verifyCommand: "pnpm test" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const state = { prepares: 0, finishes: 0 };
  built.runners.connect(reg.runnerId, (c: RunnerCommand) => {
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") reply(DIFF);
    if (c.type === "workspace.carried") reply({ carried: [] });
    if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
    if (c.type === "workspace.merge") {
      const x = c as unknown as { phase?: string; commit?: string };
      if (x.phase === "prepare") {
        state.prepares++;
        reply(PREP);
      } else {
        state.finishes++;
        reply({ status: "merged", commit: x.commit });
      }
    }
    return true;
  }, ["carried-check"]);
  const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Raise the CI limit", assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
  await db.update(tickets).set({ branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
  await db.insert(settings).values({ key: "check_queue_mode", value: "server" });
  await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ceo.id, round: 1, seq: 0, status: "approved" });
  // The quick check of the head passed: only GitHub's run before review is left.
  await db.insert(checkJobs).values({ companyId: company.id, projectId: project.id, ticketId: t.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: "tree-head", state: "passed", requestedBy: worker.id });
  const waitFor = async (what: () => Promise<boolean>, tries = 300) => {
    for (let i = 0; i < tries; i++) {
      if (await what()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  const jobs = (kind: "pre_review" | "merge") => db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, t.id), eq(checkJobs.kind, kind)));
  // The rows ci-preflight writes: a start when the run begins, a result when it ends.
  const preflightRow = async (kind: string, at: Date, passed = false) =>
    (await db.insert(checkResults).values({ companyId: company.id, ticketId: t.id, sha: HEAD, kind, passed, detail: kind === PREFLIGHT_STARTED_KIND ? worker.id : "GitHub's CI jobs passed.", at }).returning())[0]!;
  const landing = async () => ((await req("GET", `/api/tickets/${t.id}/landing`)).json() as { landing: { state: string; outcome?: string } | null }).landing;
  const ticketRow = async () => (await db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
  const openHolds = () => db.select().from(reviewHolds).where(and(eq(reviewHolds.ticketId, t.id), eq(reviewHolds.status, "open")));
  return { db, built, req, company, ticket: t, state, waitFor, jobs, preflightRow, landing, ticketRow, openHolds };
}

describe("an approval that arrives while the ticket's GitHub CI before review runs (BOS-3118)", () => {
  it("waits in Passed, held with no merge copy pushed, then merges by itself once the run ends", async () => {
    const c = await setup();
    const started = await c.preflightRow(PREFLIGHT_STARTED_KIND, new Date());
    expect(await mergeHolds(c.db, c.ticket.id)).toEqual([{ kind: "check", id: started.id, commit: HEAD, github: true }]);
    const r = await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
    expect(r.statusCode).toBeLessThan(300);
    expect(r.json()).toMatchObject({ outcome: "held" });
    // Held by Boss Man, approvals kept, still in review, nothing built or pushed (so GitHub's run is not cancelled).
    expect(await c.openHolds()).toEqual([expect.objectContaining({ reviewerAgentId: null, reviewRequestId: null })]);
    expect((await c.ticketRow()).systemState).toBe("review");
    expect(c.state.prepares).toBe(0);
    expect(await c.jobs("merge")).toEqual([]);
    expect(await c.built.review.releaseHolds(c.ticket.id)).toEqual([]);
    const queue = (await c.req("GET", `/api/companies/${c.company.id}/merge-queue`)).json() as { waiting: Array<{ ticketId: string; state: string; label: string; next: string; stuck: boolean }> };
    expect(queue.waiting.find((w) => w.ticketId === c.ticket.id)).toMatchObject({ state: "held", stuck: false, label: expect.stringContaining(GITHUB_WAIT_LABEL), next: expect.stringContaining("GitHub CI before review") });

    // The run ends (ci-preflight records its result, then calls releaseHolds): the merge starts with the gate's own check.
    await c.preflightRow(PREFLIGHT_KIND, new Date(), true);
    expect(await pendingPreflight(c.db, c.ticket.id)).toBeNull();
    expect(await c.built.review.releaseHolds(c.ticket.id)).toEqual([c.ticket.id]);
    expect(await c.openHolds()).toEqual([]);
    expect(await c.waitFor(async () => (await c.jobs("merge")).length === 1)).toBe(true);
    const [gate] = await c.jobs("merge");
    await c.db.update(checkJobs).set({ state: "passed", startedAt: new Date(), endedAt: new Date(), exitCode: 0 }).where(eq(checkJobs.id, gate!.id));
    expect(await c.waitFor(async () => (await c.landing())?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);
  });

  it("a pre-review run that fails on its own still sends a Being-checked ticket back, and no merge copy is built", async () => {
    const c = await setup();
    // Handed in: "Being checked" (BOS-1906) with GitHub's run before review going on the head.
    await c.db.update(tickets).set({ checkHoldAt: new Date() }).where(eq(tickets.id, c.ticket.id));
    await c.preflightRow(PREFLIGHT_STARTED_KIND, new Date());
    expect((await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" })).json()).toMatchObject({ outcome: "held" });
    expect(c.state.prepares).toBe(0);
    // The run ends red in a real test (not replaced by a merge push, since none was made). The hold settles as the app wires it.
    await c.db.insert(checkResults).values({ companyId: c.company.id, ticketId: c.ticket.id, sha: HEAD, kind: PREFLIGHT_KIND, passed: false, detail: "GitHub's CI jobs failed on your branch merged with main: check-worker-image", at: new Date() });
    const wakes: string[] = [];
    const pf = ciPreflightService(c.db, { hosts: {} as never, context: async () => null });
    const hold = checkHoldService(c.db, { openReviews: async () => undefined, wake: async (_a, w) => void wakes.push(w.note), ci: (id, head) => pf.holdState(id, head) });
    expect(await hold.settle(c.ticket.id)).toBe("bounced");
    expect((await c.ticketRow()).systemState).toBe("in_progress");
    expect(wakes.join("\n")).toMatch(/check-worker-image/);
    // The run's end asks for the held merge; the ticket left review, so nothing starts.
    expect(await c.built.review.releaseHolds(c.ticket.id)).toEqual([]);
    expect(c.state.prepares).toBe(0);
    expect(await c.jobs("merge")).toEqual([]);
  });

  it("a result older than the newest start belongs to an earlier run: the new run still holds", async () => {
    const c = await setup();
    await c.preflightRow(PREFLIGHT_KIND, new Date(Date.now() - 60_000), false);
    await c.preflightRow(PREFLIGHT_STARTED_KIND, new Date());
    expect(await pendingPreflight(c.db, c.ticket.id)).toMatchObject({ commit: HEAD });
  });

  it("an ended run, or a start with no result past the run's longest wait (lost), holds nothing", async () => {
    const c = await setup();
    expect(await pendingPreflight(c.db, c.ticket.id)).toBeNull();
    await c.preflightRow(PREFLIGHT_STARTED_KIND, new Date(Date.now() - PREFLIGHT_HOLD_MAX_MS - 60_000));
    expect(await pendingPreflight(c.db, c.ticket.id)).toBeNull();
    expect(await mergeHolds(c.db, c.ticket.id)).toEqual([]);
  });
});
