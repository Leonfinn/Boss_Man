// BOS-3909: direct tests of the landing outcomes in services/merge-attempt.ts (landOnce and mergePullRequest), from the
// BOS-3903 coverage sweep. Every case calls the real review service's landOnce on a real (PGlite) database, with a fake
// runner answering only the commands each outcome needs; mergePullRequest's outcomes sit below with a small stub context,
// because it reads and writes through ctx (its one direct write is the gate's merge record, BOS-3670, caught by a stub db).
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, desc, eq, sql } from "drizzle-orm";
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, decisions, projects, reviewRequests, ticketDependencies, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { mergePullRequest } from "../src/services/merge-attempt.js";
import { OVERLAP_HOLD_KIND } from "../src/services/overlap-hold.js";
import type { ReviewCtx } from "../src/services/review-ctx.js";
import type { ReviewSelf } from "../src/services/review.js";

const HEAD = "b".repeat(40);
const OTHER = "d".repeat(40);
const MERGE = "c".repeat(40);

const DIFF: WorkspaceDiff = {
  baseCommit: "a".repeat(40),
  head: HEAD,
  commits: [{ sha: HEAD, subject: "Add rate limiting" }],
  files: [{ path: "src/limit.ts", added: 1, removed: 0 }],
  diff: "diff --git a/src/limit.ts b/src/limit.ts",
  truncated: false,
};
const EMPTY_DIFF: WorkspaceDiff = { ...DIFF, commits: [], files: [], diff: "" };
const PASS = { ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 5 };

type Answers = {
  diff?: WorkspaceDiff;
  carried?: unknown;
  merge?: unknown | ((c: RunnerCommand) => unknown);
};

// The git host calls a pull-request landing makes: no open pull request yet, one opened as #5, then the host refuses to
// merge it (so the ticket waits in review). No real repository, network or token is involved.
const PR_URL = "https://github.com/Leonfinn/customer-app/pull/5";
const prFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (method === "GET" && url.includes("/pulls?")) return answer(200, []);
  if (method === "POST" && /\/pulls$/.test(url)) return answer(201, { number: 5, html_url: PR_URL, state: "open", merged: false });
  if (method === "GET" && /\/pulls\/5$/.test(url)) return answer(200, { number: 5, html_url: PR_URL, state: "open", merged: false, merged_at: null });
  if (method === "PUT" && /\/pulls\/5\/merge$/.test(url)) return answer(405, { message: "Pull request is not mergeable" });
  return answer(404, { message: `unexpected ${method} ${url}` });
}) as typeof globalThis.fetch;

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup(answers: Answers = {}) {
  const { db, close } = await openPglite();
  let clock = new Date();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: prFetch, now: () => clock });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  const state: Answers = { diff: DIFF, carried: { carried: [] }, merge: { status: "merged", commit: MERGE }, ...answers };
  built.runners.connect(reg.runnerId, (c) => {
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") reply(state.diff);
    if (c.type === "workspace.carried") reply(state.carried);
    if (c.type === "workspace.verify") reply(PASS);
    if (c.type === "workspace.merge") {
      const answer = typeof state.merge === "function" ? (state.merge as (c: RunnerCommand) => unknown)(c) : state.merge;
      // A test may do work of its own (add a link mid-check) before answering; let it.
      if (answer && typeof (answer as Promise<unknown>).then === "function") void (answer as Promise<unknown>).then(reply);
      else reply(answer);
    }
    if (c.type === "workspace.push") reply({ status: "pushed", branch: `bossman/${(c as { ticketId: string }).ticketId}`, commit: HEAD });
    if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
    return true;
  }, ["carried-check"]);
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Add rate limiting", systemState: "review", assigneeAgentId: dev.id, branch: "bossman/x", risk: "low", ...patch }).returning())[0]!;
  // A project that lands by pull request, with the token the host call needs.
  const asPullRequest = async () => {
    await db.update(projects).set({ landing: "pull_request", gitHost: "github", gitApiBase: "https://api.github.com" }).where(eq(projects.id, project.id));
    const { secret } = (await req("POST", "/api/secrets", { name: "Git token", kind: "generic", value: "not-a-real-token" })).json() as { secret: { id: string } };
    await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: co.company.id, envName: "GIT_TOKEN" });
  };
  const rowOf = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  // The words landOnce sends the author, as the wake that carries them.
  const wakeNote = async (id: string) => (await db.select({ note: wakes.note }).from(wakes).where(eq(wakes.ticketId, id)).orderBy(desc(wakes.createdAt)).limit(1))[0]?.note ?? "";
  const advanceMin = (minutes: number) => {
    clock = new Date(clock.getTime() + minutes * 60_000);
  };
  return { ...built, db, close, req, co, dev, project, state, ticket, rowOf, wakeNote, asPullRequest, advanceMin };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

describe("landOnce: the ticket and the repository", () => {
  it("done: a ticket that is already finished runs nothing again", async () => {
    const t = await ctx.ticket({ systemState: "done" });
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "done", delivered: null });
  });

  it("done: a project with no repository closes the ticket without a check", async () => {
    const project = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/projects`, { name: "Wiki only" })).json() as { id: string };
    const t = await ctx.ticket({ projectId: project.id, branch: null });
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "done", delivered: null });
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "done" });
  });

  it("empty: no code and not marked no-code is sent back, never closed", async () => {
    ctx.state.diff = EMPTY_DIFF;
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "empty" });
    expect(r.delivered).toBeTruthy();
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "in_progress" });
  });

  it("empty: a branch already inside main is sent back saying it has no commits beyond main", async () => {
    ctx.state.merge = { status: "already_merged", commit: HEAD };
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "empty" });
    expect(await ctx.wakeNote(t.id)).toContain("has no commits beyond");
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "in_progress", mergeCommit: null });
  });

  it("empty: a no-code ticket with an empty diff closes on its merge", async () => {
    ctx.state.diff = EMPTY_DIFF;
    const t = await ctx.ticket({ noCode: true });
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "done" });
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "done" });
  });
});

describe("landOnce: the merge answer", () => {
  it("merged: records the merge commit and finishes the ticket", async () => {
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "merged" });
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "done", mergeCommit: MERGE });
  });

  it("conflicts: sends the branch back naming the files that clash", async () => {
    ctx.state.merge = { status: "conflicts", files: ["src/limit.ts"] };
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "conflicts" });
    expect(await ctx.wakeNote(t.id)).toContain("src/limit.ts");
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "in_progress", mergeCommit: null });
  });

  it("uncommitted: sends the files back to be committed", async () => {
    ctx.state.merge = { status: "uncommitted", files: ["draft.ts"] };
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "uncommitted" });
    expect(await ctx.wakeNote(t.id)).toContain("draft.ts");
  });

  it("migration_journal: refuses the merge and says what is wrong", async () => {
    ctx.state.merge = { status: "migration_journal", problems: ["entry 12 is older than 11"] };
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "migration_journal" });
    expect(await ctx.wakeNote(t.id)).toContain("entry 12 is older than 11");
  });

  it("branch_changed: a commit after the approval goes back for a new review", async () => {
    ctx.state.merge = { status: "branch_moved", head: OTHER, pinned: HEAD };
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "branch_changed" });
    expect(await ctx.wakeNote(t.id)).toContain(OTHER.slice(0, 8));
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "in_progress" });
  });

  it("lock_wait: main moved under the merge, so it is tried again", async () => {
    ctx.state.merge = { status: "main_moved" };
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "lock_wait", delivered: null });
  });

  it("verify_failed: a failed check goes back to the author with the output", async () => {
    ctx.state.merge = { status: "check_failed", command: "scripts/check-all.sh", result: { ok: false, exitCode: 1, timedOut: false, output: "src/limit.ts: boom", ms: 10 } };
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "verify_failed" });
    expect(await ctx.wakeNote(t.id)).toContain("boom");
  });

  it("check_stuck: a check killed from outside is a stuck check, not the author's failure", async () => {
    ctx.state.merge = { status: "check_failed", command: "scripts/check-all.sh", result: { ok: false, exitCode: 137, timedOut: false, output: "Killed", ms: 999 } };
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "check_stuck", delivered: null });
  });

  it("pull_request: a pushed branch opens a pull request and waits on it", async () => {
    await ctx.asPullRequest();
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "pull_request" });
    expect(await ctx.rowOf(t.id)).toMatchObject({ pullRequestNumber: 5, pullRequestUrl: PR_URL });
  });

  // BOS-3747: a same-files ordering link added while the check ran says nothing about its failure, so the failure is the
  // author's to fix: the ticket goes back (verify_failed), instead of being held "Passed, held" on that link.
  it("a standing failure goes back, not into a same-file ordering hold", async () => {
    const blocker = await ctx.ticket({ title: "Urgent landing", branch: "bossman/urgent", systemState: "in_progress" });
    const t = await ctx.ticket();
    ctx.state.merge = async () => {
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: blocker.id, until: "merged" });
      await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: t.id, kind: OVERLAP_HOLD_KIND, summary: "Held before review behind urgent", detail: { blockerIds: [blocker.id] } });
      return { status: "check_failed", command: "scripts/check-all.sh", result: { ok: false, exitCode: 1, timedOut: false, output: "src/limit.ts: boom", ms: 10 } };
    };
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "verify_failed" });
  });

  it("carried: a branch carrying another open ticket's unmerged work is held, not merged", async () => {
    const other = await ctx.ticket({ title: "Rate limit headers", branch: "bossman/other", systemState: "in_progress" });
    ctx.state.carried = { carried: [{ ticketId: other.id, contained: false }] };
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "carried" });
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "review", mergeCommit: null });
  });
});

// BOS-4636: the merge gate's send-backs are Boss Man's own steps, recorded structurally on the state activity row, so
// the stuck-work ledger's backwards-move rule raises no fault even when the fix takes more than 5 minutes.
describe("landOnce send-backs and the stuck-work ledger's backwards-move rule (BOS-4636)", () => {
  const approvedRound = async (ticketId: string) => {
    const now = Date.now();
    await ctx.db.insert(reviewRequests).values({ ticketId, kind: "code", reviewerAgentId: ctx.dev.id, round: 1, status: "approved", createdAt: new Date(now - 3_600_000), decidedAt: new Date(now - 1_800_000) });
  };
  const stateRows = (ticketId: string) => ctx.db.select().from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, "state")));
  const backwardsFaults = (ticketId: string) =>
    ctx.db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, ctx.co.company.id), sql`${decisions.context}->'fault'->>'key' = ${`backwards-move:${ticketId}`}`));
  const ledgerPastBackwardsDeadline = async (ticketId: string) => {
    await ctx.ledger.pass();
    ctx.advanceMin(6);
    await ctx.ledger.pass();
    return backwardsFaults(ticketId);
  };
  const cases: Array<{ name: string; outcome: string; reason: string; arrange: (ticketId: string) => Promise<void> | void }> = [
    {
      name: "conflict with main",
      outcome: "conflicts",
      reason: "merge conflicts",
      arrange: () => {
        ctx.state.merge = { status: "conflicts", files: ["src/limit.ts"] };
      },
    },
    {
      name: "failed gate check",
      outcome: "verify_failed",
      reason: "verify failed",
      arrange: () => {
        ctx.state.merge = { status: "check_failed", command: "scripts/check-all.sh", result: { ok: false, exitCode: 1, timedOut: false, output: "src/limit.ts: boom", ms: 10 } };
      },
    },
    {
      name: "failed quick check",
      outcome: "verify_failed",
      reason: "quick check failed",
      arrange: async (ticketId) => {
        await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId, kind: "pre_review", scope: "quick", commit: HEAD, tree: "tree-1", state: "failed", reason: "vitest: 3 tests failed" });
      },
    },
    {
      name: "uncommitted files",
      outcome: "uncommitted",
      reason: "commit",
      arrange: () => {
        ctx.state.merge = { status: "uncommitted", files: ["draft.ts"] };
      },
    },
    {
      name: "migration journal",
      outcome: "migration_journal",
      reason: "migration journal",
      arrange: () => {
        ctx.state.merge = { status: "migration_journal", problems: ["entry 12 is older than 11"] };
      },
    },
    {
      name: "nothing to merge (empty diff)",
      outcome: "empty",
      reason: "nothing changed",
      arrange: () => {
        ctx.state.diff = EMPTY_DIFF;
      },
    },
    {
      name: "nothing to merge (branch has nothing beyond main)",
      outcome: "empty",
      reason: "branch has nothing beyond main",
      arrange: () => {
        ctx.state.merge = { status: "already_merged", commit: HEAD };
      },
    },
    {
      name: "branch changed after approval",
      outcome: "branch_changed",
      reason: "branch changed after approval",
      arrange: () => {
        ctx.state.merge = { status: "branch_moved", head: OTHER, pinned: HEAD };
      },
    },
  ];

  for (const c of cases) {
    it(`${c.name}: the real send-back records Boss Man's mark and raises no backwards-move fault`, async () => {
      const t = await ctx.ticket();
      await approvedRound(t.id);
      await c.arrange(t.id);
      const r = await ctx.review.landOnce(t.id, "Reviewer");
      expect(r).toMatchObject({ outcome: c.outcome });
      const rows = await stateRows(t.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.summary).toBe(`review -> in_progress: Boss Man sent this back: ${c.reason}`);
      expect(rows[0]!.detail).toMatchObject({ source: "boss-man-send-back", reason: c.reason });
      expect(await ledgerPastBackwardsDeadline(t.id)).toHaveLength(0);
    });
  }

  it("work with every review passed moved out of review by an agent still raises the backwards-move fault", async () => {
    const t = await ctx.ticket();
    await approvedRound(t.id);
    await ctx.work.updateTicket(t.id, { state: "in_progress", byAgentId: ctx.dev.id });
    await ctx.ledger.pass();
    ctx.advanceMin(6);
    await ctx.ledger.pass();
    expect(await backwardsFaults(t.id)).toHaveLength(1);
  });
});

// BOS-4086: a check failure on an approved ticket sends it back; In progress means work being done now, so when its assignee
// already holds the In progress limit (2 by default) it waits in Ready, held, with the failing step in its note, and nobody is
// woken then (the idle-slot sweep wakes the agent when a slot frees, BOS-4062). With room it goes to In progress as before.
describe("landOnce: a check failure when the assignee is at the In progress limit (BOS-4086)", () => {
  const gateFails = () => {
    ctx.state.merge = { status: "check_failed", command: "scripts/check-all.sh", result: { ok: false, exitCode: 1, timedOut: false, output: "src/limit.ts: boom", ms: 10 } };
  };
  const atLimit = async () => {
    await ctx.ticket({ title: "Doing one", branch: "bossman/one", systemState: "in_progress" });
    await ctx.ticket({ title: "Doing two", branch: "bossman/two", systemState: "in_progress" });
  };
  const failedQuickCheck = async (ticketId: string) =>
    ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId, kind: "pre_review", scope: "quick", commit: HEAD, tree: "tree-1", state: "failed", reason: "vitest: 3 tests failed in apps/server" });
  const wakesOf = async (id: string) => (await ctx.db.select().from(wakes).where(eq(wakes.ticketId, id))).length;

  it("the gate's own check failing goes to Ready, held, with the failing step in the note, and wakes nobody", async () => {
    await atLimit();
    gateFails();
    const t = await ctx.ticket();
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "verify_failed" });
    expect(r.delivered).toContain("not woken now");
    const after = await ctx.rowOf(t.id);
    expect(after).toMatchObject({ systemState: "ready" });
    expect(after.wipHeldAt).not.toBeNull();
    expect(after.stateNote).toContain("scripts/check-all.sh");
    expect(after.stateNote).toContain("at the limit");
    expect(await wakesOf(t.id)).toBe(0);
    // The full failure still reaches the ticket's conversation for the agent to read.
    const said = (await ctx.db.select({ text: ticketMessages.text }).from(ticketMessages).where(eq(ticketMessages.ticketId, t.id))).map((m) => m.text).join("\n");
    expect(said).toContain("boom");
  });

  it("the quick check of the approved head failing goes to Ready, held, with the reason in the note, and wakes nobody", async () => {
    await atLimit();
    const t = await ctx.ticket();
    await failedQuickCheck(t.id);
    const r = await ctx.review.landOnce(t.id, "Reviewer");
    expect(r).toMatchObject({ outcome: "verify_failed" });
    const after = await ctx.rowOf(t.id);
    expect(after).toMatchObject({ systemState: "ready" });
    expect(after.wipHeldAt).not.toBeNull();
    expect(after.stateNote).toContain("3 tests failed in apps/server");
    expect(await wakesOf(t.id)).toBe(0);
  });

  it("with room (one in progress) the gate's check failing goes to In progress and wakes the agent: today's behaviour", async () => {
    await ctx.ticket({ title: "Doing one", branch: "bossman/one", systemState: "in_progress" });
    gateFails();
    const t = await ctx.ticket();
    await ctx.review.landOnce(t.id, "Reviewer");
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "in_progress", wipHeldAt: null });
    expect(await ctx.wakeNote(t.id)).toContain("boom");
  });

  it("with room the failed quick check goes to In progress and wakes the agent", async () => {
    const t = await ctx.ticket();
    await failedQuickCheck(t.id);
    await ctx.review.landOnce(t.id, "Reviewer");
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "in_progress", wipHeldAt: null });
    expect(await wakesOf(t.id)).toBe(1);
  });

  it("a ticket the CEO marked urgent goes to In progress even at the limit, as that urgent start may", async () => {
    await atLimit();
    gateFails();
    const t = await ctx.ticket({ urgent: true, keptMarkBy: "ceo" });
    await ctx.review.landOnce(t.id, "Reviewer");
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "in_progress", wipHeldAt: null });
    expect(await ctx.wakeNote(t.id)).toContain("boom");
  });

  it("an urgent mark the owner or the CEO did not make waits in Ready at the limit like any other (BOS-4466)", async () => {
    await atLimit();
    gateFails();
    const t = await ctx.ticket({ urgent: true });
    await ctx.review.landOnce(t.id, "Reviewer");
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "ready" });
    expect(await wakesOf(t.id)).toBe(0);
  });

  it("a send-back for any other reason (a clash with main) still goes to In progress at the limit", async () => {
    await atLimit();
    ctx.state.merge = { status: "conflicts", files: ["src/limit.ts"] };
    const t = await ctx.ticket();
    await ctx.review.landOnce(t.id, "Reviewer");
    expect(await ctx.rowOf(t.id)).toMatchObject({ systemState: "in_progress", wipHeldAt: null });
    expect(await ctx.wakeNote(t.id)).toContain("src/limit.ts");
  });

  it("the held ticket is woken by the idle-slot sweep, with the failing step, once the agent has room", async () => {
    await atLimit();
    gateFails();
    const t = await ctx.ticket();
    await ctx.review.landOnce(t.id, "Reviewer");
    // The sweep reads "started before" from the ticket's history (BOS-4062); the ticket was in progress before its review.
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: t.id, kind: "state", summary: "ready -> in_progress" } as never);
    await ctx.sweeps.run();
    expect(await wakesOf(t.id)).toBe(0);
    const [one] = await ctx.db.select().from(tickets).where(eq(tickets.title, "Doing one"));
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, one!.id));
    await ctx.sweeps.run();
    const [woke] = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, t.id));
    expect(woke?.note).toContain("Your WIP limit has room again");
    expect(woke?.note).toContain("scripts/check-all.sh");
  });
});

// mergePullRequest only reads and writes through its context, so the outcomes are shown against a small stub: the
// git host says whether the pull request merged on its own, and wait() is the ticket staying in review with the host's reason.
describe("mergePullRequest", () => {
  const ticketRow = (patch: Record<string, unknown> = {}) => ({
    id: "t1", companyId: "co1", title: "Add rate limiting", systemState: "review", pullRequestNumber: 5,
    pullRequestHead: HEAD, pullRequestUrl: "https://github.com/Leonfinn/customer-app/pull/5", ...patch,
  });

  function stub(opts: { get?: unknown; merge?: unknown; t?: Record<string, unknown>; others?: unknown[]; carried?: string[] }) {
    const t = ticketRow(opts.t);
    const closeAfterMerge = vi.fn(async () => ({ outcome: "merged", delivered: null }));
    const wait = vi.fn(async (_t: unknown, note: string) => ({ outcome: "pull_request", delivered: null, detail: { note } }));
    const gitHosts = {
      get: vi.fn(async () => opts.get ?? { merged: false, closed: false }),
      merge: vi.fn(async () => opts.merge ?? { merged: true, commit: MERGE }),
    };
    // BOS-3670: a merge the host accepts is kept as the gate's own (ticket_merges.gate_pushed), so the stub holds a db that records the insert.
    const merges: Array<Record<string, unknown>> = [];
    const db = { insert: () => ({ values: (v: Record<string, unknown>) => ({ onConflictDoNothing: () => ({ returning: async () => { merges.push(v); return [{ id: "m1" }]; } }) }) }) };
    const c = {
      db,
      deps: { gitHosts },
      ticketWithRepo: async () => ({ t, repoUrl: "https://github.com/Leonfinn/customer-app.git", defaultBranch: "main", gitHost: "github", gitApiBase: "https://api.github.com" }),
      prTarget: async () => ({ cfg: { kind: "github", apiBase: "https://api.github.com", owner: "Leonfinn", repo: "customer-app" }, token: "not-a-real-token" }),
      closeAfterMerge,
      otherOpenBranches: async () => opts.others ?? [],
      carriedOnHost: async () => opts.carried ?? [],
      wait,
    } as unknown as ReviewCtx;
    return { ctx: c, closeAfterMerge, wait, gitHosts, t, merges };
  }

  it("merged: a pull request already merged on the host finishes the ticket", async () => {
    const s = stub({ get: { merged: true, mergeCommit: MERGE } });
    const r = await mergePullRequest.call({} as ReviewSelf, s.ctx, "t1");
    expect(r).toMatchObject({ outcome: "merged" });
    expect(s.closeAfterMerge).toHaveBeenCalledWith(s.t, MERGE);
    expect(s.gitHosts.merge).not.toHaveBeenCalled();
  });

  it("merged: a merge the host accepts finishes the ticket on the host's commit", async () => {
    const s = stub({ merge: { merged: true, commit: MERGE } });
    const r = await mergePullRequest.call({} as ReviewSelf, s.ctx, "t1");
    expect(r).toMatchObject({ outcome: "merged" });
    expect(s.gitHosts.merge).toHaveBeenCalledWith(expect.anything(), "not-a-real-token", 5, expect.objectContaining({ headSha: HEAD }));
    expect(s.closeAfterMerge).toHaveBeenCalledWith(s.t, MERGE);
    // BOS-3670: Boss Man's own merge call is recorded as the gate's, so the instruction-file review excuses that commit.
    expect(s.merges).toEqual([expect.objectContaining({ ticketId: "t1", commit: MERGE.toLowerCase(), gatePushed: true })]);
  });

  it("a pull request already merged on the host (by hand) is not recorded as the gate's", async () => {
    const s = stub({ get: { merged: true, mergeCommit: MERGE } });
    await mergePullRequest.call({} as ReviewSelf, s.ctx, "t1");
    expect(s.merges).toEqual([]);
  });

  it("pull_request: the host will not merge it yet, so the ticket waits with the host's reason", async () => {
    const s = stub({ merge: { merged: false, note: "Pull request is still waiting for a required check" } });
    const r = await mergePullRequest.call({} as ReviewSelf, s.ctx, "t1");
    expect(r).toMatchObject({ outcome: "pull_request" });
    expect(s.wait).toHaveBeenCalledWith(s.t, "Pull request is still waiting for a required check");
    expect(s.closeAfterMerge).not.toHaveBeenCalled();
  });

  it("pull_request: a closed pull request waits for it to be reopened", async () => {
    const s = stub({ get: { merged: false, closed: true } });
    const r = await mergePullRequest.call({} as ReviewSelf, s.ctx, "t1");
    expect(r).toMatchObject({ outcome: "pull_request" });
    expect(s.wait).toHaveBeenCalledWith(s.t, expect.stringContaining("closed on the host"));
  });

  it("pull_request: a branch carrying another ticket's work waits for that ticket first", async () => {
    const s = stub({ others: [{ ticketId: "t2", branch: "bossman/other", title: "Rate limit headers", risk: "low" }], carried: ["t2"] });
    const r = await mergePullRequest.call({} as ReviewSelf, s.ctx, "t1");
    expect(r).toMatchObject({ outcome: "pull_request" });
    expect(s.wait).toHaveBeenCalledWith(s.t, expect.stringContaining("Rate limit headers"));
    expect(s.gitHosts.merge).not.toHaveBeenCalled();
  });

  it("a ticket with no pull request is refused, and a finished one is not merged twice", async () => {
    const none = stub({ t: { pullRequestNumber: null } });
    await expect(mergePullRequest.call({} as ReviewSelf, none.ctx, "t1")).rejects.toThrow(/no pull request/i);
    const done = stub({ t: { systemState: "done" } });
    expect(await mergePullRequest.call({} as ReviewSelf, done.ctx, "t1")).toMatchObject({ outcome: "merged" });
    expect(done.gitHosts.get).not.toHaveBeenCalled();
  });
});
