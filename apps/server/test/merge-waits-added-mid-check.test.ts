// BOS-3888: a waits-on link added while an approved ticket's merge check runs must stop the push. On 6 Dec the CEO linked
// BOS-3381 to wait for BOS-3379 while BOS-3381's merge check was already running; it merged anyway. The queued-check re-read
// (BOS-1833) leaves a running check alone because "the hold still stops the merge before it lands", but heldBeforePush read
// only the release window, so a link added during the check was never read on a pass. Here: the check is running, the link is
// added, the check passes, and nothing is pushed: the attempt ends in "Passed, held" with the approvals kept. The control
// (no link) merges as normal. A fake runner prepares one tree and merges it on finish; the test plays the check queue by hand.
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
import { activity, checkJobs, projects, reviewHolds, reviewRequests, settings, ticketDependencies, tickets } from "../src/db/schema.js";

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
    await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ceo.id, round: 1, seq: 0, status: "approved" });
    return t;
  };
  const waitFor = async (what: () => Promise<boolean>, tries = 300) => {
    for (let i = 0; i < tries; i++) {
      if (await what()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  const mergeJobs = (ticketId: string) => db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge")));
  /** The gate's merge check is queued; mark it running, as a runner that claimed it would. */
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
  return { db, req, newTicket, waitFor, startGate, passGate, landing, ticketRow, openHolds, lineRows, state };
}

describe("a waits-on link added while the merge check runs (BOS-3888)", () => {
  it("stops the push: Passed, held on the new link, approvals kept, nothing merged", async () => {
    const c = await setup();
    const t = await c.newTicket("Gemini follow-up");
    const blocker = await c.newTicket("Gemini subscription");
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    await c.startGate(t.id);
    // The link comes while the check runs: a queued check would be stopped by the BOS-1833 re-read, a running one is not.
    await c.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: blocker.id, until: "merged" });
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(0);
    expect(await c.openHolds(t.id)).toHaveLength(1);
    expect(await c.lineRows(t.id, "hold_started")).toEqual([expect.objectContaining({ hold: "waits_on" })]);
    expect((await c.ticketRow(t.id)).systemState).toBe("review");
    expect((await c.ticketRow(t.id)).mergedAt).toBeNull();
    // Approvals kept.
    const reviews = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(reviews.every((x) => x.status === "approved")).toBe(true);
  });

  it("control: with no link added the same passed check is pushed", async () => {
    const c = await setup();
    const t = await c.newTicket("Gemini follow-up");
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    await c.startGate(t.id);
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);
    expect(await c.openHolds(t.id)).toEqual([]);
  });
});
