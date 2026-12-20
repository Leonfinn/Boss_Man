// BOS-4454: never raise an owner sign-off card on a review round whose approvals lack one matching commit head,
// and always record both a visible conversation bounce (keepBounce) and an attempt_failed merge-queue row
// whenever merge-attempt.ts sends an approved ticket back to In progress.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { DEFAULT_REVIEW_POLICY, type ReviewPolicy, type RunnerCommand, type WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { activity, agents, decisions, reviewRequests, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { MERGE_LINE_KIND, type MergeLineEvent } from "../src/services/merge-line.js";
import { landingText } from "../src/services/review.js";
import { derivedSignoff, restoreSignoffCard, sweepMissingSignoffs } from "../src/services/signoff.js";

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let app: ReturnType<typeof buildApp> | undefined;

beforeAll(async () => {
  shared = await sharedDatabase();
});

afterAll(async () => {
  await (await app)?.app.close();
  await shared.close();
});

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_SHA = "1".repeat(40);

type SetupOptions = {
  diffHead?: () => string;
  diffFiles?: () => WorkspaceDiff["files"];
  diffCommits?: () => WorkspaceDiff["commits"];
  covers?: () => boolean;
  merge?: (c: RunnerCommand) => unknown;
  risk?: "low" | "medium" | "high";
};

async function setup(opts: SetupOptions = {}) {
  await shared.reset();
  const { db } = shared;
  const built = await (app ??= buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" }));
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });

  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const [senior] = await db.insert(agents).values({ companyId: company.id, name: "Rod", role: "worker", agentKind: "claude", title: "Senior Reviewer", template: "senior-dev" }).returning();
  const [sec] = await db.insert(agents).values({ companyId: company.id, name: "Jane", role: "worker", agentKind: "claude", title: "Security Reviewer" }).returning();
  const [infra] = await db.insert(agents).values({ companyId: company.id, name: "Dougal", role: "worker", agentKind: "claude", title: "Infra Reviewer" }).returning();

  const policy: ReviewPolicy = structuredClone(DEFAULT_REVIEW_POLICY);
  policy.high.kinds = { security: sec!.id, infra: infra!.id };
  policy.high.ownerSignoff = true;
  await req("PUT", `/api/companies/${company.id}/review-policy`, policy);

  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Boss Man" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/boss-man.git" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };

  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c: RunnerCommand) => {
    sent.push(c);
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") {
      const head = opts.diffHead ? opts.diffHead() : HEAD_A;
      const files = opts.diffFiles ? opts.diffFiles() : [{ path: "apps/server/src/example.ts", added: 3, removed: 1 }];
      const commits = opts.diffCommits ? opts.diffCommits() : [{ sha: head, subject: "Work" }];
      reply({ baseCommit: BASE_SHA, head, commits, files, diff: "diff --git a/x b/x", truncated: false } satisfies WorkspaceDiff);
    }
    if (c.type === "workspace.covers") {
      const covers = opts.covers ? opts.covers() : false;
      reply({ covers, reason: covers ? "" : "new code", newCommits: covers ? 0 : 1, handMerges: 0 });
    }
    if (c.type === "workspace.verify") reply({ ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 5 });
    if (c.type === "workspace.carried") reply({ carried: [] });
    if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
    if (c.type === "workspace.merge") {
      reply(opts.merge ? opts.merge(c) : { status: "merged", commit: "c".repeat(40) });
    }
    return true;
  }, ["carried-check", "signoff-covers", "merge-pin"]);

  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Harden review sign-off", assigneeAgentId: worker.id, risk: opts.risk ?? "high", state: "review" })).json() as { id: string };
  await db.update(tickets).set({ branch: `bossman/${ticket.id}` }).where(eq(tickets.id, ticket.id));

  const row = async () => (await db.select().from(tickets).where(eq(tickets.id, ticket.id)))[0]!;
  const signoffCards = () =>
    db.select().from(decisions).where(and(sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${ticket.id}`));
  const systemBounces = async () =>
    (await db.select({ text: ticketMessages.text, author: ticketMessages.author }).from(ticketMessages).where(eq(ticketMessages.ticketId, ticket.id)).orderBy(asc(ticketMessages.createdAt)))
      .filter((m) => m.author === "system")
      .map((m) => m.text);
  const failedAttempts = async () =>
    (await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticket.id), eq(activity.kind, MERGE_LINE_KIND))).orderBy(asc(activity.at)))
      .map((r) => r.detail as unknown as MergeLineEvent)
      .filter((e): e is Extract<MergeLineEvent, { event: "attempt_failed" }> => e.event === "attempt_failed");

  return { ...built, db, req, company, worker, senior: senior!, sec: sec!, infra: infra!, ticket, sent, row, signoffCards, systemBounces, failedAttempts };
}

describe("sign-off cards check passedHead before asking the owner (BOS-4454)", () => {
  it("does not raise an owner sign-off card when one approved review in a high-risk round has no recorded head (BOS-4329 shape)", async () => {
    const c = await setup({ risk: "high" });
    await c.db.insert(reviewRequests).values([
      { ticketId: c.ticket.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "security", reviewerAgentId: c.sec.id, round: 1, seq: 0, status: "approved", head: null, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "infra", reviewerAgentId: c.infra.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
    ]);
    await c.db.delete(wakes);

    const t = await c.row();
    const res = await c.review.approve(t, { reviewer: "Rod and Jane and Dougal", reviewerAgentId: c.infra.id });
    expect(res).toMatchObject({ verdict: "approved", outcome: "branch_changed" });
    expect(await c.signoffCards()).toHaveLength(0);
    expect((await c.row()).systemState).toBe("in_progress");

    const bounces = await c.systemBounces();
    expect(bounces).toHaveLength(1);
    expect(bounces[0]).toContain("no commit recorded");
    expect(bounces[0]).toContain(HEAD_A.slice(0, 8));

    const workerWakes = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(workerWakes.length).toBeGreaterThanOrEqual(1);
  });

  it("does not raise an owner sign-off card when two approved reviews are stamped on different heads", async () => {
    const c = await setup({ risk: "high" });
    await c.db.insert(reviewRequests).values([
      { ticketId: c.ticket.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "security", reviewerAgentId: c.sec.id, round: 1, seq: 0, status: "approved", head: HEAD_B, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "infra", reviewerAgentId: c.infra.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
    ]);

    const res = await c.review.approve(await c.row(), { reviewer: "Rod and Jane and Dougal", reviewerAgentId: c.infra.id });
    expect(res).toMatchObject({ verdict: "approved", outcome: "branch_changed" });
    expect(await c.signoffCards()).toHaveLength(0);
    expect((await c.row()).systemState).toBe("in_progress");
    expect((await c.systemBounces())[0]).toContain("different commits");
  });

  it("derivedSignoff and sweepMissingSignoffs do not raise a sign-off card for mixed or partially unstamped rounds", async () => {
    const c = await setup({ risk: "high" });
    await c.db.insert(reviewRequests).values([
      { ticketId: c.ticket.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "security", reviewerAgentId: c.sec.id, round: 1, seq: 0, status: "approved", head: null, decidedAt: new Date() },
    ]);

    const t = await c.row();
    expect(await derivedSignoff(c.db, t)).toEqual({ state: "reviews_pending" });
    expect(await restoreSignoffCard(c.db, t, "test")).toBeNull();
    expect(await sweepMissingSignoffs(c.db)).toBe(0);
    expect(await c.signoffCards()).toHaveLength(0);
  });

  it("does not raise an owner sign-off card when the branch moved to an uncovered commit after approvals", async () => {
    const c = await setup({ risk: "high", diffHead: () => HEAD_B, covers: () => false });
    await c.db.insert(reviewRequests).values([
      { ticketId: c.ticket.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "security", reviewerAgentId: c.sec.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "infra", reviewerAgentId: c.infra.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
    ]);

    const res = await c.review.approve(await c.row(), { reviewer: "Rod and Jane and Dougal", reviewerAgentId: c.infra.id });
    expect(res).toMatchObject({ verdict: "approved", outcome: "branch_changed" });
    expect(await c.signoffCards()).toHaveLength(0);
    expect((await c.row()).systemState).toBe("in_progress");
    const bounces = await c.systemBounces();
    expect(bounces).toHaveLength(1);
    expect(bounces[0]).toContain(HEAD_A.slice(0, 8));
    expect(bounces[0]).toContain(HEAD_B.slice(0, 8));
  });

  it("still raises a sign-off card when all approvals match one head, and keeps legacy all-unstamped rounds working", async () => {
    const c = await setup({ risk: "high" });
    await c.db.insert(reviewRequests).values([
      { ticketId: c.ticket.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "security", reviewerAgentId: c.sec.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "infra", reviewerAgentId: c.infra.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
    ]);
    const res = await c.review.approve(await c.row(), { reviewer: "Rod and Jane and Dougal", reviewerAgentId: c.infra.id });
    expect(res).toMatchObject({ verdict: "approved", outcome: "owner_review" });
    const cards = await c.signoffCards();
    expect(cards).toHaveLength(1);
    expect((cards[0]!.context as { head?: string }).head).toBe(HEAD_A);

    // Legacy round with no stamped heads at all remains waiting for sign-off.
    const c2 = await setup({ risk: "high" });
    await c2.db.insert(reviewRequests).values([
      { ticketId: c2.ticket.id, kind: "code", reviewerAgentId: c2.senior.id, round: 1, seq: 0, status: "approved", head: null, decidedAt: new Date() },
    ]);
    expect((await derivedSignoff(c2.db, await c2.row())).state).toBe("waiting");
    expect(await sweepMissingSignoffs(c2.db)).toBe(1);
  });
});

describe("merge-attempt.ts records keepBounce and attempt_failed on every bounce (BOS-4454)", () => {
  it("approved heads differ (including on owner-approved paths): raises no sign-off card, records keepBounce and attempt_failed", async () => {
    const c = await setup({
      risk: "medium",
      diffFiles: () => [{ path: "scripts/check-all.sh", added: 2, removed: 0 }],
    });
    await c.db.insert(reviewRequests).values([
      { ticketId: c.ticket.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
      { ticketId: c.ticket.id, kind: "security", reviewerAgentId: c.sec.id, round: 1, seq: 0, status: "approved", head: null, decidedAt: new Date() },
    ]);

    const r = await c.review.land(c.ticket.id, "the owner");
    expect(r.outcome).toBe("branch_changed");
    expect(await c.signoffCards()).toHaveLength(0);
    expect((await c.row()).systemState).toBe("in_progress");
    expect(c.sent.some((m) => m.type === "workspace.merge")).toBe(false);

    const bounces = await c.systemBounces();
    expect(bounces).toHaveLength(1);
    expect(bounces[0]).toContain("different commits");
    expect(bounces[0]).toContain(HEAD_A.slice(0, 8));

    expect(await c.failedAttempts()).toMatchObject([{ reason: "landing_refused", note: "approved_heads_differ" }]);
    expect(landingText(r, { branch: "main", assignee: "Engineer" })).toContain("different commits");
  });

  it("branch_moved during merge records keepBounce and attempt_failed", async () => {
    const c = await setup({
      risk: "low",
      merge: () => ({ status: "branch_moved", head: HEAD_B, pinned: HEAD_A }),
    });
    await c.db.insert(reviewRequests).values([
      { ticketId: c.ticket.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
    ]);

    const r = await c.review.land(c.ticket.id, "Rod");
    expect(r.outcome).toBe("branch_changed");
    expect((await c.row()).systemState).toBe("in_progress");

    const bounces = await c.systemBounces();
    expect(bounces).toHaveLength(1);
    expect(bounces[0]).toContain(HEAD_A.slice(0, 8));
    expect(bounces[0]).toContain(HEAD_B.slice(0, 8));

    expect(await c.failedAttempts()).toMatchObject([{ reason: "landing_refused", note: "branch_changed" }]);
  });

  it("conflicts, uncommitted, migration_journal, and empty bounces each record keepBounce and attempt_failed", async () => {
    const cases: Array<{
      name: string;
      opts: SetupOptions;
      outcome: string;
      bounceText: string;
      failReason: string;
      failNote?: string;
    }> = [
      {
        name: "conflicts",
        opts: { risk: "low", merge: () => ({ status: "conflicts", files: ["apps/server/test/main-ci.test.ts"] }) },
        outcome: "conflicts",
        bounceText: "conflicts with main in apps/server/test/main-ci.test.ts",
        failReason: "conflict",
      },
      {
        name: "uncommitted",
        opts: { risk: "low", merge: () => ({ status: "uncommitted", files: ["draft.ts"] }) },
        outcome: "uncommitted",
        bounceText: "draft.ts",
        failReason: "landing_refused",
        failNote: "uncommitted",
      },
      {
        name: "migration_journal",
        opts: { risk: "low", merge: () => ({ status: "migration_journal", problems: ["entry 12 precedes 11"] }) },
        outcome: "migration_journal",
        bounceText: "entry 12 precedes 11",
        failReason: "landing_refused",
        failNote: "migration_journal",
      },
      {
        name: "empty",
        opts: { risk: "low", diffFiles: () => [], diffCommits: () => [] },
        outcome: "empty",
        bounceText: "Nothing in the repository changed",
        failReason: "landing_refused",
        failNote: "empty",
      },
    ];

    for (const tc of cases) {
      const c = await setup(tc.opts);
      await c.db.insert(reviewRequests).values([
        { ticketId: c.ticket.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 0, status: "approved", head: HEAD_A, decidedAt: new Date() },
      ]);
      const r = await c.review.land(c.ticket.id, "Rod");
      expect(r.outcome, tc.name).toBe(tc.outcome);
      expect((await c.row()).systemState, tc.name).toBe("in_progress");
      const bounces = await c.systemBounces();
      expect(bounces, tc.name).toHaveLength(1);
      expect(bounces[0], tc.name).toContain(tc.bounceText);
      const failed = await c.failedAttempts();
      expect(failed, tc.name).toMatchObject([{ reason: tc.failReason, ...(tc.failNote ? { note: tc.failNote } : {}) }]);
    }
  });
});
