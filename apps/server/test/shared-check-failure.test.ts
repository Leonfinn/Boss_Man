// DR-085 (BOS-3247), A1 of 1 Dec: the same check line failed on unrelated tickets and each failure went only to its own
// assignee, who each chased the same machine fault. Now the second ticket that fails the same way, when neither branch changed
// the failing file, raises ONE fault to the infra engineer; the failing tickets are held on it, not sent back, and are tried
// again when it closes. Runs the real merge gate (queue-runner.ts plays the check queue), the real ledger and the real holds.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

// Hoisted so it is set before review.ts reads it: a landing re-reads its queued check job this often (BOS-1503).
vi.hoisted(() => { process.env.BOSSMAN_CHECK_JOB_POLL_MS = "20"; });
import { and, eq, sql } from "drizzle-orm";
import { SENIOR_DEV_TEMPLATE, type RunnerCommand, type WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, decisions, projects, reviewRequests, tickets, wakes } from "../src/db/schema.js";
import { checkQueue } from "../src/services/check-queue.js";
import { holdView } from "../src/services/review-holds.js";
import { ciBaseKey, ciFailureKey, joinMainCiFailure, logFailureKey, noteCheckFailure, CHECK_FAILURE_KIND } from "../src/services/check-failure-key.js";
import { record } from "../src/services/activity.js";
import { CHECK_JOBS, playQueue, QUEUE_PREPARED } from "./helpers/queue-runner.js";

let ctx: Awaited<ReturnType<typeof setup>>;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined as never;
});

const HEAD = "b".repeat(40);
const MERGE = "c".repeat(40);
const OK = { ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 5 };
/** A machine fault: the step that failed, and a line that names no file. */
const DISK = { ok: false, exitCode: 2, timedOut: false, output: "FAIL  typecheck (exit 2)\nError: ENOSPC: no space left on device, write\n", ms: 5 };
/** A real failure in one file. */
const IN_FILE = (file: string) => ({ ok: false, exitCode: 1, timedOut: false, output: `FAIL  test (exit 1)\n  FAIL  ${file} > adds up\nAssertionError: expected 1 to be 2\n`, ms: 5 });

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/site.git" });
  await db.update(projects).set({ verifyCommand: "pnpm check" }).where(eq(projects.id, project.id));
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  const state = { verify: OK as typeof DISK | typeof OK, files: new Map<string, string[]>() };
  const diff = (ticketId: string): WorkspaceDiff => ({ baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Add it" }], files: (state.files.get(ticketId) ?? ["src/own.ts"]).map((path) => ({ path, added: 1, removed: 0 })), diff: "diff --git a/src/a.ts b/src/a.ts\n+x", truncated: false });
  const queue = playQueue(built.checks, reg.runnerId, async () => state.verify);
  const closeAll = async () => (queue.stop(), await close());
  built.runners.connect(reg.runnerId, (c) => {
    sent.push(c);
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") reply(diff((c as unknown as { ticketId: string }).ticketId));
    if (c.type === "check.run") queue.run(c);
    if (c.type === "workspace.merge") reply(c.phase === "prepare" ? QUEUE_PREPARED : { status: "merged", commit: MERGE });
    if (c.type === "workspace.migrations") reply({ needed: false, reason: "none" });
    if (c.type === "workspace.carried") reply({ carried: [] });
    if (c.type === "workspace.covers") reply({ covers: false, reason: "new code", newCommits: 0, handMerges: 0 });
    return true;
  }, ["carried-check", "signoff-covers", CHECK_JOBS]);
  const hire = async (name: string, set: Partial<typeof agents.$inferInsert> = {}) => {
    const a = (await req("POST", `/api/companies/${company.id}/agents`, { name })).json() as { id: string };
    if (Object.keys(set).length) await db.update(agents).set(set).where(eq(agents.id, a.id));
    return a;
  };
  const worker = await hire("Engineer");
  const infra = await hire("Infra", { template: "senior-infra" });
  const reviewer = await hire("Reviewer", { template: SENIOR_DEV_TEMPLATE });
  const ticket = async (title: string, files: string[]) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
    await db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "review", branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    state.files.set(t.id, files);
    return t.id;
  };
  const approve = async (ticketId: string) => {
    await db.insert(reviewRequests).values({ ticketId, kind: "code", reviewerAgentId: reviewer.id, round: 1 });
    return built.review.submit(ticketId, { verdict: "approved", reviewer: "Reviewer", reviewerAgentId: reviewer.id });
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const faults = () => db.select().from(decisions).where(and(eq(decisions.companyId, company.id), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`, sql`${decisions.context}->'fault'->>'kind' = 'shared-check-failure'`));
  const faultWakes = () => db.select().from(wakes).where(eq(wakes.reason, "fault"));
  const authorWakes = (id: string) => db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.agentId, worker.id)));
  return { ...built, db, close: closeAll, req, company, project, worker, infra, ticket, approve, row, faults, faultWakes, authorWakes, state };
}

/** Waits for the background merge to finish (the landing marker says when), with a deadline rather than a fixed sleep. */
async function settled(id: string) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const l = await ctx.review.landing(id);
    if (l?.state === "finished") return l;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("the merge never finished");
}

describe("the same failing check on two tickets is one fault, and both are held on it (criterion 1, A1)", () => {
  it("replays A1: the second ticket raises one fault to the infra engineer; both tickets are held, neither author gets a fix wake, both are retried when it closes", async () => {
    ctx = await setup();
    ctx.state.verify = DISK;
    const a = await ctx.ticket("Add the export button", ["src/export.ts"]);
    const b = await ctx.ticket("Tidy the settings page", ["src/settings.ts"]);
    // The first failure is the first of its kind: it goes back to its author as always.
    expect(await ctx.approve(a)).toMatchObject({ outcome: "verify_failed" });
    expect((await ctx.row(a)).systemState).toBe("in_progress");
    expect(await ctx.faults()).toHaveLength(0);
    // The second one fails the same way, and no branch changed anything the failure names: one fault, ticket b held.
    expect(await ctx.approve(b)).toMatchObject({ outcome: "held" });
    const cards = await ctx.faults();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ forAgentId: ctx.infra.id, status: "open" });
    expect(cards[0]!.question).toContain("The same check failure is on 2 tickets within 2 hours");
    expect(cards[0]!.question).toContain('"Add the export button"');
    expect(cards[0]!.question).toContain('"Tidy the settings page"');
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe("check-step:typecheck:error: enospc: no space left on device, write");
    expect((await ctx.faultWakes()).map((w) => w.agentId)).toEqual([ctx.infra.id]);
    // Both tickets sit in review as "Passed, held" on the fault card, and no author has a fix wake to act on.
    for (const id of [a, b]) {
      expect((await ctx.row(id)).systemState).toBe("review");
      expect(await holdView(ctx.db, id)).toMatchObject({ system: true, reviewer: null });
      expect((await ctx.authorWakes(id)).filter((w) => w.status === "queued")).toEqual([]);
    }
    // A third ticket that fails the same way is held at once on the same card, with no new card.
    const c = await ctx.ticket("Rename a button", ["src/button.ts"]);
    expect(await ctx.approve(c)).toMatchObject({ outcome: "held" });
    expect(await ctx.faults()).toHaveLength(1);
    // The fix lands, the card closes, and every held ticket is tried again by itself and merges.
    ctx.state.verify = OK;
    await ctx.db.update(decisions).set({ status: "withdrawn", answeredAt: new Date() }).where(eq(decisions.id, cards[0]!.id));
    expect((await ctx.review.releaseHolds()).sort()).toEqual([a, b, c].sort());
    for (const id of [a, b, c]) {
      await settled(id);
      expect((await ctx.row(id)).mergeCommit).toBe(MERGE);
    }
  });

  it("a branch that changed the file the failure names owns it: sent back as before, and it does not count toward the fault", async () => {
    ctx = await setup();
    const a = await ctx.ticket("Change the adder", ["src/math.ts", "test/math.test.ts"]);
    const b = await ctx.ticket("Unrelated page", ["src/page.ts"]);
    ctx.state.verify = IN_FILE("test/math.test.ts");
    expect(await ctx.approve(a)).toMatchObject({ outcome: "verify_failed" });
    // b fails with the same line, but a's branch changed that file: a's failure is its own, so b stands alone: sent back.
    expect(await ctx.approve(b)).toMatchObject({ outcome: "verify_failed" });
    expect(await ctx.faults()).toHaveLength(0);
    expect((await ctx.row(a)).systemState).toBe("in_progress");
    expect((await ctx.row(b)).systemState).toBe("in_progress");
  });

  it("an author who already started on the first ticket keeps it: only the unstarted one is held", async () => {
    ctx = await setup();
    ctx.state.verify = DISK;
    const a = await ctx.ticket("Add the export button", ["src/export.ts"]);
    const b = await ctx.ticket("Tidy the settings page", ["src/settings.ts"]);
    expect(await ctx.approve(a)).toMatchObject({ outcome: "verify_failed" });
    // The author of a is already working on it (a run began after the failure).
    await ctx.db.insert((await import("../src/db/schema.js")).runs).values({ companyId: ctx.company.id, agentId: ctx.worker.id, ticketId: a, startedAt: new Date(Date.now() + 1000) });
    expect(await ctx.approve(b)).toMatchObject({ outcome: "held" });
    expect((await ctx.row(a)).systemState).toBe("in_progress");
    expect((await ctx.row(b)).systemState).toBe("review");
    expect(await ctx.faults()).toHaveLength(1);
  });
});

describe("a failed quick check before review is recorded, and raises no fault (review round 1)", () => {
  it("two tickets whose pre-review quick checks fail the same way are sent back as always; no fault, no infra wake, and the hold is not claimed", async () => {
    // Rod and Freddy: the app's hook raised the shared fault from this path, but the pre-review bounce sends the ticket back and
    // wakes its author, so the card said "held, not sent back" while it was, and the infra engineer and both authors all chased it.
    ctx = await setup();
    ctx.state.verify = DISK;
    const ids = [await ctx.ticket("Add the export button", ["src/export.ts"]), await ctx.ticket("Tidy the settings page", ["src/settings.ts"])];
    for (const id of ids) {
      await ctx.db.update(tickets).set({ checkHoldAt: new Date() }).where(eq(tickets.id, id));
      await checkQueue(ctx.db).enqueue({ companyId: ctx.company.id, projectId: ctx.project.id, ticketId: id, kind: "pre_review", scope: "quick", commit: HEAD, tree: `${"7".repeat(39)}${ids.indexOf(id)}` });
    }
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const rows = await Promise.all(ids.map((id) => ctx.row(id)));
      if (rows.every((r) => r.systemState === "in_progress")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    for (const id of ids) expect((await ctx.row(id)).systemState).toBe("in_progress");
    // Both failures are recorded as evidence with the same key...
    const rows = await ctx.db.select().from(activity).where(eq(activity.kind, CHECK_FAILURE_KIND));
    expect(rows.map((r) => (r.detail as { source: string }).source)).toEqual(["pre_review", "pre_review"]);
    expect(new Set(rows.map((r) => (r.detail as { key: string }).key)).size).toBe(1);
    // ...and raise nothing: the authors have the send-back, and no fault claims the tickets are held.
    expect(await ctx.faults()).toHaveLength(0);
    expect(await ctx.faultWakes()).toEqual([]);
    for (const id of ids) expect(await holdView(ctx.db, id)).toBeNull();
    // A merge-gate failure of the same kind afterwards still counts them as evidence (2 tickets: the two earlier ones plus this one).
    ctx.state.verify = DISK;
    const c = await ctx.ticket("Rename a button", ["src/button.ts"]);
    expect(await ctx.approve(c)).toMatchObject({ outcome: "held" });
    expect(await ctx.faults()).toHaveLength(1);
  });
});

describe("the key, the window and GitHub CI at the gate (criterion 7)", () => {
  const deps = (found: Array<{ kind: string; f: Record<string, unknown> }> = [], open: { id: string } | null = null) => ({
    fault: async (kind: string, f: Record<string, unknown>) => (found.push({ kind, f }), { id: "card" }),
    open: async () => open,
  });
  const ticketRow = async (title: string, files: string[]) => {
    const [p] = await ctx.db.select().from(projects).where(eq(projects.id, ctx.project.id));
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.company.id, projectId: p!.id, title, systemState: "review", diffFiles: files }).returning();
    return t!;
  };

  it("normalises the first error line so numbers, ids and temp paths do not split one fault into many, and strips the exit code from the step", () => {
    const one = logFailureKey("FAIL  typecheck (exit 2)\nError: ENOSPC: no space left on device, write '/tmp/abc123/x'\n");
    const two = logFailureKey("FAIL  typecheck (exit 137)\nError: ENOSPC: no space left on device, write '/tmp/zzz999/y'\n");
    expect(one!.key).toBe(two!.key);
    expect(one!.key.startsWith("check-step:typecheck:")).toBe(true);
    expect(logFailureKey("nothing here")).toBeNull();
  });

  it("2 tickets within 2 hours raise one fault; the same failure 2 hours and 1 minute apart does not", async () => {
    ctx = await setup();
    const key = logFailureKey(DISK.output)!;
    const found: Array<{ kind: string; f: Record<string, unknown> }> = [];
    const a = await ticketRow("A", ["src/a.ts"]);
    const b = await ticketRow("B", ["src/b.ts"]);
    const t0 = new Date();
    expect(await noteCheckFailure(ctx.db, deps(found), a, { ...key, source: "gate_check", at: new Date(t0.getTime() - (120 * 60_000 + 60_000)) })).toBeNull();
    expect(await noteCheckFailure(ctx.db, deps(found), b, { ...key, source: "gate_check", at: t0 })).toBeNull();
    expect(found).toEqual([]);
    const c = await ticketRow("C", ["src/c.ts"]);
    expect(await noteCheckFailure(ctx.db, deps(found), c, { ...key, source: "gate_check", at: new Date(t0.getTime() + 60_000) })).toMatchObject({ cardId: "card" });
    expect(found).toHaveLength(1);
    expect(found[0]!.kind).toBe("shared-check-failure");
  });

  it("GitHub CI at the gate: the same workflow, job and step failing on 2 tickets raises one fault, and a main-CI failure with the same key joins it", async () => {
    ctx = await setup();
    const failing = { workflow: "CI", job: "check", step: "Run tests", test: "apps/web/test/page.test.tsx > renders", paths: ["apps/web/test/page.test.tsx"] };
    const k = ciFailureKey(failing);
    expect(k.key.startsWith(ciBaseKey("CI", "check", "Run tests"))).toBe(true);
    expect(ciBaseKey("CI", "check", "Run tests")).toBe("ci:ci / check / run tests");
    const found: Array<{ kind: string; f: Record<string, unknown> }> = [];
    const a = await ticketRow("A", ["apps/server/src/a.ts"]);
    const b = await ticketRow("B", ["apps/server/src/b.ts"]);
    expect(await noteCheckFailure(ctx.db, deps(found), a, { ...k, source: "github_ci" })).toBeNull();
    expect(await noteCheckFailure(ctx.db, deps(found), b, { ...k, source: "github_ci" })).toMatchObject({ cardId: "card" });
    expect(found).toHaveLength(1);
    expect(String((found[0]!.f.ref as { words: string }).words)).toContain("2 tickets within 2 hours");
    // A branch that changed the failing test file is its own failure and never counts.
    const own = await ticketRow("Own", ["apps/web/test/page.test.tsx"]);
    expect(await noteCheckFailure(ctx.db, deps(found), own, { ...k, source: "github_ci" })).toBeNull();
    // Main failing at the same workflow, job and step joins the open fault (through the real ledger below it).
    const real = { fault: (kind: Parameters<typeof ctx.ledger.found>[0], f: Parameters<typeof ctx.ledger.found>[1]) => ctx.ledger.found(kind, f), open: (companyId: string, key: string) => ctx.ledger.openFault(companyId, key) };
    // (a and b above already failed with this key: the next failure through the real ledger raises the one real card.)
    const card = await noteCheckFailure(ctx.db, real, b, { ...k, source: "github_ci", at: new Date() });
    expect(card).not.toBeNull();
    expect(await ctx.faults()).toHaveLength(1);
    const before = ((await ctx.faults())[0]!.context as { items?: unknown[] }).items?.length ?? 0;
    expect(await joinMainCiFailure(ctx.db, { fault: (kind, f) => ctx.ledger.found(kind, f) }, { companyId: ctx.company.id, mainKey: "ci / check / run tests", url: "https://example.com/run/1", line: "Main's CI failed at check → Run tests." })).toBe(true);
    const after = await ctx.faults();
    expect(after).toHaveLength(1);
    expect(((after[0]!.context as { items?: unknown[] }).items?.length ?? 0)).toBeGreaterThan(before);
    // Main failing at a different step joins nothing.
    expect(await joinMainCiFailure(ctx.db, { fault: (kind, f) => ctx.ledger.found(kind, f) }, { companyId: ctx.company.id, mainKey: "ci / check / lint", url: "u", line: "l" })).toBe(false);
  });

  it("the failure rows are kept as activity (kind check_failure_key) with the key and files, and a main failure never counts as a ticket", async () => {
    ctx = await setup();
    const a = await ticketRow("A", ["src/a.ts"]);
    await noteCheckFailure(ctx.db, deps(), a, { key: "check-step:lint:x", files: ["src/a.ts"], source: "pre_review", jobId: "job-1" });
    const [r] = await ctx.db.select().from(activity).where(eq(activity.kind, CHECK_FAILURE_KIND));
    expect(r!.detail).toMatchObject({ key: "check-step:lint:x", source: "pre_review", files: ["src/a.ts"], jobId: "job-1" });
    await record(ctx.db, { companyId: ctx.company.id, kind: CHECK_FAILURE_KIND, summary: "main", detail: { key: "check-step:lint:x", source: "main_ci", files: [] } });
    const found: Array<{ kind: string; f: Record<string, unknown> }> = [];
    const b = await ticketRow("B", ["src/b.ts"]);
    // a owns the failing file src/a.ts? No: b's failure names no file; a's row names src/a.ts which a changed: a does not count, main does not count.
    expect(await noteCheckFailure(ctx.db, deps(found), b, { key: "check-step:lint:x", files: [], source: "gate_check" })).toBeNull();
    expect(found).toEqual([]);
  });
});
