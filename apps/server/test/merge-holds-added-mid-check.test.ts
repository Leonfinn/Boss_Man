// BOS-3925: every hold kind returned by mergeHolds (hold card, reviewer approved_hold, open owner sign-off card,
// pending own check, waits-on link) added while an approved ticket's merge check runs must stop the push in
// heldBeforePush: nothing is pushed, a hold_started row is written, and the ticket stays in review as Passed, held
// with its approvals kept. For a waits-on link read just before the push, the activity text and landing text must not
// claim that the check did not run.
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
import { activity, checkJobs, decisions, projects, reviewHolds, reviewRequests, settings, ticketDependencies, tickets } from "../src/db/schema.js";
import { createHold } from "../src/services/review-holds.js";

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
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/customer-app.git", verifyCommand: "pnpm test" });
  await db.update(projects).set({ gitHost: "github", gitApiBase: "https://api.github.com" }).where(eq(projects.id, project.id));
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const state = { prepares: 0, finishes: 0 };
  built.runners.connect(reg.runnerId, (c: RunnerCommand) => {
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") {
      const diff: WorkspaceDiff = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/src/a.ts b/src/a.ts", truncated: false };
      reply(diff);
    }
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
  await db.insert(settings).values({ key: "check_queue_mode", value: "server" });
  const newTicket = async (title: string) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}`, diffFiles: ["src/a.ts"] }).where(eq(tickets.id, t.id));
    // The quick check of the head passed, so nothing else holds it (BOS-2303).
    await db.insert(checkJobs).values({ companyId: company.id, projectId: project.id, ticketId: t.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: `tree-${t.id}`, state: "passed", requestedBy: worker.id });
    const [review] = await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ceo.id, round: 1, seq: 0, status: "approved" }).returning();
    return { id: t.id, reviewId: review!.id };
  };
  const waitFor = async (what: () => Promise<boolean>, tries = 300) => {
    for (let i = 0; i < tries; i++) {
      if (await what()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  const mergeJobs = (ticketId: string) => db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge")));
  const startGate = async (ticketId: string) => {
    expect(await waitFor(async () => state.prepares === 1)).toBe(true);
    expect(await waitFor(async () => (await mergeJobs(ticketId)).length === 1)).toBe(true);
    const [gate] = await mergeJobs(ticketId);
    await db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.id, gate!.id));
  };
  const passGate = async (ticketId: string) => {
    const [gate] = await mergeJobs(ticketId);
    await db.update(checkJobs).set({ state: "passed", endedAt: new Date(), exitCode: 0 }).where(eq(checkJobs.id, gate!.id));
  };
  const landing = async (ticketId: string) => ((await req("GET", `/api/tickets/${ticketId}/landing`)).json() as { landing: { state: string; outcome?: string; text?: string } | null }).landing;
  const ticketRow = async (ticketId: string) => (await db.select().from(tickets).where(eq(tickets.id, ticketId)))[0]!;
  const openHolds = (ticketId: string) => db.select().from(reviewHolds).where(and(eq(reviewHolds.ticketId, ticketId), eq(reviewHolds.status, "open")));
  const lineRows = async (ticketId: string, event: string) =>
    (await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, "merge_line")))).map((r) => r.detail as Record<string, unknown>).filter((d) => d.event === event);
  const holdActivities = async (ticketId: string) =>
    db.select({ summary: activity.summary }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, "review_hold_started")));
  const approvalsKept = async (ticketId: string) => {
    const reviews = await db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, ticketId));
    return reviews.length > 0 && reviews.every((x) => x.status === "approved");
  };
  return { db, company, ceo, worker, project, req, newTicket, waitFor, startGate, passGate, landing, ticketRow, openHolds, lineRows, holdActivities, approvalsKept, state };
}

describe("every hold kind added while the merge check runs stops the push (BOS-3925)", () => {
  it("hold card: stops the push, writes hold_started, sits in review as Passed, held with approvals kept", async () => {
    const c = await setup();
    const t = await c.newTicket("Change held by card");
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    await c.startGate(t.id);
    const [card] = await c.db
      .insert(decisions)
      .values({ companyId: c.company.id, kind: "question", raisedByAgentId: c.ceo.id, question: "Should this merge before Friday?", options: ["Yes", "No"], recommendedOption: "Yes", context: { type: "question", holdsMerge: true } })
      .returning();
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: card!.id });
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(0);
    expect((await c.landing(t.id))?.outcome).toBe("held");
    expect(await c.lineRows(t.id, "hold_started")).toEqual([expect.objectContaining({ hold: "card", decisionId: card!.id })]);
    expect((await c.ticketRow(t.id)).systemState).toBe("review");
    expect((await c.ticketRow(t.id)).mergedAt).toBeNull();
    expect(await c.approvalsKept(t.id)).toBe(true);
  });

  it("reviewer approved_hold: stops the push, writes hold_started, sits in review as Passed, held with approvals kept", async () => {
    const c = await setup();
    const t = await c.newTicket("Change held by reviewer");
    const blocker = await c.newTicket("Prerequisite change");
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    await c.startGate(t.id);
    await createHold(c.db, { ticketId: t.id, reviewRequestId: t.reviewId, reviewerAgentId: c.ceo.id, reason: "Wait for prerequisite change", releaseAt: null, waits: [{ ticketId: blocker.id }] });
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(0);
    expect((await c.landing(t.id))?.outcome).toBe("held");
    expect(await c.openHolds(t.id)).toHaveLength(1);
    expect(await c.lineRows(t.id, "hold_started")).toEqual([expect.objectContaining({ hold: "review_hold" })]);
    expect((await c.ticketRow(t.id)).systemState).toBe("review");
    expect((await c.ticketRow(t.id)).mergedAt).toBeNull();
    expect(await c.approvalsKept(t.id)).toBe(true);
  });

  it("open owner sign-off card: stops the push, writes hold_started, sits in review as Passed, held with approvals kept", async () => {
    const c = await setup();
    const t = await c.newTicket("High-risk change needing sign-off");
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    await c.startGate(t.id);
    const [card] = await c.db
      .insert(decisions)
      .values({ companyId: c.company.id, kind: "question", raisedByAgentId: null, question: "Merge it, or send it back?", options: ["Approve and merge", "Send it back"], recommendedOption: "Approve and merge", context: { type: "risk_review", ticketId: t.id, head: HEAD } })
      .returning();
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(0);
    expect((await c.landing(t.id))?.outcome).toBe("held");
    expect(await c.lineRows(t.id, "hold_started")).toEqual([expect.objectContaining({ hold: "sign_off", decisionId: card!.id })]);
    expect((await c.ticketRow(t.id)).systemState).toBe("review");
    expect((await c.ticketRow(t.id)).mergedAt).toBeNull();
    expect(await c.approvalsKept(t.id)).toBe(true);
  });

  it("pending own check: stops the push, writes hold_started, sits in review as Passed, held with approvals kept", async () => {
    const c = await setup();
    const t = await c.newTicket("Change with new quick check");
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    await c.startGate(t.id);
    // A newer quick check on a commit with no pass yet starts while the merge job runs.
    await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: c.project.id, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "d".repeat(40), tree: `tree-new-${t.id}`, state: "running", requestedBy: c.worker.id, queuedAt: new Date(Date.now() + 1000) });
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(0);
    expect((await c.landing(t.id))?.outcome).toBe("held");
    expect(await c.openHolds(t.id)).toHaveLength(1);
    expect(await c.lineRows(t.id, "hold_started")).toEqual([expect.objectContaining({ hold: "quick_check" })]);
    expect((await c.ticketRow(t.id)).systemState).toBe("review");
    expect((await c.ticketRow(t.id)).mergedAt).toBeNull();
    expect(await c.approvalsKept(t.id)).toBe(true);
  });

  it("waits-on link added mid-check: activity and landing text do not say the check did not run", async () => {
    const c = await setup();
    const t = await c.newTicket("Change waiting on link");
    const blocker = await c.newTicket("Blocking change");
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    await c.startGate(t.id);
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: blocker.id, until: "merged" });
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(0);
    const l = await c.landing(t.id);
    expect(l?.outcome).toBe("held");
    expect(l?.text).not.toMatch(/nothing was checked|check didn't run/i);
    expect(l?.text).toMatch(/nothing was pushed/i);
    const acts = await c.holdActivities(t.id);
    expect(acts).toHaveLength(1);
    expect(acts[0]!.summary).not.toMatch(/check didn't run/i);
    expect(acts[0]!.summary).toMatch(/nothing was pushed/i);
  });

  it("control: with no hold of any kind, a passing merge job still pushes as before", async () => {
    const c = await setup();
    const t = await c.newTicket("Unholdable clean change");
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    await c.startGate(t.id);
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);
    expect(await c.openHolds(t.id)).toEqual([]);
    expect(await c.lineRows(t.id, "hold_started")).toEqual([]);
  });
});
