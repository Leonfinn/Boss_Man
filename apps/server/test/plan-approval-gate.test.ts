// BOS-4900: refuse handing in a plan-first ticket whose plan is not approved (agent and Boss Man moves),
// keep planning on when an agent rates its risk below high, tell the ticket and agent once on a refused
// Boss Man sweep move without repeating, and let tickets already in review still finish.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand } from "@boss-man/shared";

vi.hoisted(() => { process.env.BOSSMAN_CHECK_JOB_POLL_MS = "20"; });
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, decisions, reviewRequests, runs, ticketDependencies, ticketMessages, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { checkHoldService } from "../src/services/check-hold.js";
import { OVERLAP_HOLD_KIND, settleHeldBeforeReview } from "../src/services/overlap-hold.js";
import { OVERLAP_DECLINED_KIND, returnHeldToReview } from "../src/services/overlap-return.js";
import { sweepSignedOffStuck } from "../src/services/signoff.js";
import { moveTicket } from "../src/services/ticket-moves.js";
import { CHECK_JOBS, playQueue, QUEUE_PREPARED } from "./helpers/queue-runner.js";

const HEAD = "b".repeat(40);
const TREE = "1".repeat(40);
const MERGED = "c".repeat(40);
const PLAN_APPROVAL_REFUSAL = "This ticket is plan-first and its plan is not approved. Submit the plan and wait for the answer before handing the work in.";
const PLAN_APPROVAL_REFUSED_KIND = "plan_approval_refused";
const PLAN_APPROVAL_WAKE_REASON = "plan approval needed";
const PLAN =
  "For the owner: Limit checks now hold up under a burst. You will notice fewer slow moments and nothing else.\n\n" +
  "Outcome: When this works, the owner sees fewer slow moments under a burst.\n\n" +
  "Design A (chosen): sliding window in memory.\nDesign B (rejected): fixed bucket with burst spikes.\n\n" +
  "1. Read the limiter.\n2. Add the window test.";

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup(opts: { listen?: boolean; repoUrl?: string | null } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
  });
  let base = "";
  if (opts.listen) {
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  }
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const reviewer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Reviewer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  if (opts.repoUrl !== null) {
    await req("PATCH", `/api/projects/${project.id}`, { repoUrl: opts.repoUrl ?? "https://example.com/app.git", verifyCommand: "true" });
  }
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  const clients: Client[] = [];
  const queue = playQueue(built.checks, reg.runnerId, () => ({ ok: true, exitCode: 0, timedOut: false, output: "ok" }));
  ctx = {
    close: async () => {
      for (const client of clients) await client.close().catch(() => undefined);
      queue.stop();
      await built.app.close();
      await close();
    },
  };
  built.runners.connect(
    reg.runnerId,
    (c) => {
      sent.push(c);
      if (c.type === "check.run") queue.run(c);
      if (c.type === "workspace.diff")
        queueMicrotask(() =>
          built.runners.resolveReply({
            requestId: c.requestId,
            ok: true,
            data: { baseCommit: "a".repeat(40), head: HEAD, tree: TREE, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "", truncated: false },
          }),
        );
      if (c.type === "workspace.file") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { content: "#!/bin/sh\nexit 0\n" } }));
      if (c.type === "workspace.head") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { head: HEAD } }));
      if (c.type === "workspace.verify") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 1 } }));
      if (c.type === "workspace.merge") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: c.phase === "prepare" ? QUEUE_PREPARED : { status: "merged", commit: MERGED } }));
      if (c.type === "workspace.migrations") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { needed: false, reason: "None" } }));
      return true;
    },
    [CHECK_JOBS],
  );
  const ticket = async (fields: Record<string, unknown>) =>
    (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id, ...fields })).json() as { id: string; systemState: string; planFirst: boolean; risk: string | null };
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { ...built, db, req, company, ceo, worker, reviewer, project, sent, ticket, mcp };
}

describe("plan-first hand-in refusal (BOS-4900)", () => {
  it("refuses agent and Boss Man moves to review/done before approval with no check queued, allows owner moves and cancels, and accepts after approval", async () => {
    const c = await setup({ listen: true });
    const workerMcp = await c.mcp(c.worker.id);
    const ceoMcp = await c.mcp(c.ceo.id);

    // Unapproved plan-first code ticket in progress: agent's move to review or done is refused with no check/runner call.
    const t = await c.ticket({ planFirst: true, risk: "high", state: "in_progress" });
    await c.db.update(tickets).set({ branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    c.sent.length = 0;
    const toReview = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "review", summary: "Finished" } });
    expect(isError(toReview)).toBe(true);
    expect(textOf(toReview)).toBe(PLAN_APPROVAL_REFUSAL);
    expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, t.id))).toHaveLength(0);
    expect(c.sent.filter((cmd) => cmd.type === "workspace.diff" || cmd.type === "check.run")).toHaveLength(0);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("in_progress");

    const toDone = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "done", summary: "Finished" } });
    expect(isError(toDone)).toBe(true);
    expect(textOf(toDone)).toBe(PLAN_APPROVAL_REFUSAL);

    // Passing outcome "cancelled" on a move to review is still a hand-in, not a cancel, and is refused before any check.
    const toReviewWithCancelOutcome = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "review", outcome: "cancelled", summary: "Finished" } });
    expect(isError(toReviewWithCancelOutcome)).toBe(true);
    expect(textOf(toReviewWithCancelOutcome)).toBe(PLAN_APPROVAL_REFUSAL);
    expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, t.id))).toHaveLength(0);
    expect(c.sent.filter((cmd) => cmd.type === "workspace.diff" || cmd.type === "check.run")).toHaveLength(0);

    // Same for a no-code plan-first ticket.
    const noCode = await c.ticket({ planFirst: true, risk: "medium", noCode: true, state: "in_progress" });
    const noCodeDone = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: noCode.id, state: "done", summary: "Finished" } });
    expect(isError(noCodeDone)).toBe(true);
    expect(textOf(noCodeDone)).toBe(PLAN_APPROVAL_REFUSAL);

    // Boss Man's own internal move into review or done is refused from backlog, ready, in_progress and blocked.
    for (const from of ["backlog", "ready", "in_progress", "blocked"] as const) {
      const m = await c.ticket({ planFirst: true, state: from });
      for (const to of ["review", "done"] as const) {
        let caught: unknown;
        try {
          await moveTicket(c.db, m.id, to, { internal: true, overLimit: true });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toBe(PLAN_APPROVAL_REFUSAL);
      }
    }

    // Cancelling still works (both CEO MCP and Boss Man internal).
    const toCancel = await c.ticket({ planFirst: true, state: "in_progress" });
    const cancelled = await ceoMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: toCancel.id, state: "done", outcome: "cancelled", summary: "Not needed." } });
    expect(isError(cancelled)).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, toCancel.id)))[0]).toMatchObject({ systemState: "done", outcome: "cancelled" });

    const internalCancel = await c.ticket({ planFirst: true, state: "ready" });
    const ic = await moveTicket(c.db, internalCancel.id, "done", { internal: true, overLimit: true, outcome: "cancelled" });
    expect(ic.ticket).toMatchObject({ systemState: "done", outcome: "cancelled" });

    // Owner's own moves still work.
    const ownerMoved = await c.ticket({ planFirst: true, state: "in_progress" });
    const rOwner = await c.req("POST", `/api/tickets/${ownerMoved.id}/state`, { state: "review" });
    expect(rOwner.statusCode).toBe(200);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, ownerMoved.id)))[0]!.systemState).toBe("review");

    // After plan approval, moves are accepted (agent review, agent no-code done, and Boss Man internal review).
    const submitRes = await workerMcp.callTool({ name: "submit_plan", arguments: { ticketId: t.id, plan: PLAN } });
    expect(isError(submitRes), textOf(submitRes)).toBe(false);
    const planCard = (await c.db.select().from(decisions)).find((d) => (d.context as { ticketId?: string; plan?: boolean } | null)?.ticketId === t.id && (d.context as { plan?: boolean } | null)?.plan);
    expect(planCard).toBeTruthy();
    const approveRes = await c.req("POST", `/api/decisions/${planCard!.id}/answer`, { answer: "Approve plan" });
    expect(approveRes.statusCode).toBe(200);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.planApprovedAt).not.toBeNull();

    const approvedToReview = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "review", summary: "Built as approved." } });
    expect(isError(approvedToReview), textOf(approvedToReview)).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("review");

    await c.db.update(tickets).set({ planApprovedAt: new Date() }).where(eq(tickets.id, noCode.id));
    const approvedNoCodeDone = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: noCode.id, state: "done", summary: "Done as approved." } });
    expect(isError(approvedNoCodeDone), textOf(approvedNoCodeDone)).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, noCode.id)))[0]!.systemState).toBe("done");

    await workerMcp.close();
    await ceoMcp.close();
  });

  it("before approval still allows submit_plan, raise_decision, ticket_reply, saving state note, nudge, blocked, backlog, and request_check", async () => {
    const c = await setup({ listen: true });
    const workerMcp = await c.mcp(c.worker.id);
    const t = await c.ticket({ planFirst: true, risk: "high", state: "in_progress" });

    // 1. Reply on the ticket.
    const reply = await workerMcp.callTool({
      name: "ticket_reply",
      arguments: { ticketId: t.id, text: "I am drafting the plan now. Nothing for you to do.\n\nDetails:\nReading limiter code." },
    });
    expect(isError(reply), textOf(reply)).toBe(false);

    // 2. Save its state note (same state: in_progress).
    const note = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "in_progress", summary: "Reading the limiter code before submitting the plan." } });
    expect(isError(note), textOf(note)).toBe(false);

    // 3. Nudge a colleague.
    const nudged = await workerMcp.callTool({ name: "nudge", arguments: { agent: "Reviewer", ticketId: t.id, why: "Quick question on the existing rate-limit policy." } });
    expect(isError(nudged), textOf(nudged)).toBe(false);

    // 4. Ask for a check.
    const checked = await workerMcp.callTool({ name: "request_check", arguments: { ticketId: t.id } });
    expect(isError(checked), textOf(checked)).toBe(false);
    expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, t.id))).toHaveLength(1);

    // 5. Raise a question card.
    const q = await workerMcp.callTool({
      name: "raise_decision",
      arguments: {
        blocksTicketId: t.id,
        question: "Should the limiter apply to internal health routes too?",
        options: ["Skip health routes", "Limit all routes"],
        recommended: "Skip health routes",
        recommendedWhy: "Health checks must stay fast even under load.",
        triedFirst: "Checked docs and existing middleware; neither states whether health checks are exempt.",
      },
    });
    expect(isError(q), textOf(q)).toBe(false);

    // 6. Move to blocked (held by the open card).
    const blocked = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "blocked", summary: "Waiting on the health-route question card." } });
    expect(isError(blocked), textOf(blocked)).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("blocked");

    // 7. Move to backlog.
    const backlog = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "backlog", summary: "Parked while waiting." } });
    expect(isError(backlog), textOf(backlog)).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("backlog");

    // 8. Submit the plan.
    const plan = await workerMcp.callTool({ name: "submit_plan", arguments: { ticketId: t.id, plan: PLAN } });
    expect(isError(plan), textOf(plan)).toBe(false);

    await workerMcp.close();
  });

  it("keeps planning on when a CEO or manager rates a not-yet-started plan-first ticket below high, while the owner's rating change works as before", async () => {
    const c = await setup({ listen: true });
    const ceoMcp = await c.mcp(c.ceo.id);

    // Unrated plan-first ticket in backlog rated medium by CEO -> planning stays on.
    const unrated = await c.ticket({ planFirst: true, state: "backlog" });
    const r1 = await ceoMcp.callTool({ name: "set_ticket_risk", arguments: { ticketId: unrated.id, risk: "medium", reason: "Medium risk change." } });
    expect(isError(r1), textOf(r1)).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, unrated.id)))[0]).toMatchObject({ risk: "medium", planFirst: true });

    // Low-rated plan-first ticket in ready raised to medium by CEO -> planning stays on.
    const low = await c.ticket({ planFirst: true, risk: "low", state: "ready" });
    const r2 = await ceoMcp.callTool({ name: "set_ticket_risk", arguments: { ticketId: low.id, risk: "medium", reason: "Broader than expected." } });
    expect(isError(r2), textOf(r2)).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, low.id)))[0]).toMatchObject({ risk: "medium", planFirst: true });

    // Non-plan-first ticket rated high by CEO still turns planning on.
    const plain = await c.ticket({ planFirst: false, state: "ready" });
    const r3 = await ceoMcp.callTool({ name: "set_ticket_risk", arguments: { ticketId: plain.id, risk: "high", reason: "Touches auth." } });
    expect(isError(r3), textOf(r3)).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, plain.id)))[0]).toMatchObject({ risk: "high", planFirst: true });

    // Owner's own rating change on a not-yet-started ticket still switches planning off below high.
    const ownerTicket = await c.ticket({ planFirst: true, risk: "high", state: "ready" });
    const rOwner = await c.req("PATCH", `/api/tickets/${ownerTicket.id}`, { risk: "medium" });
    expect(rOwner.statusCode).toBe(200);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, ownerTicket.id)))[0]).toMatchObject({ risk: "medium", planFirst: false });

    await ceoMcp.close();
  });

  it("tells the ticket and its agent why once when Boss Man's own move into review is refused, and does not repeat on the next sweep", async () => {
    const c = await setup();

    // 1. check-hold sweepProgress: unapproved plan-first ticket with a live pre_review check job.
    const t = await c.ticket({ planFirst: true, risk: "high", state: "in_progress" });
    await c.db.insert(checkJobs).values({
      companyId: c.company.id,
      projectId: c.project.id,
      ticketId: t.id,
      kind: "pre_review",
      scope: "quick",
      commit: HEAD,
      tree: TREE,
      state: "queued",
      priority: 1,
    });
    const branchHead = vi.fn(async () => HEAD);
    const wake = vi.fn(async () => ({ id: randomUUID(), outcome: "queued" }));
    const hold = checkHoldService(c.db, { openReviews: async () => undefined, wake, branchHead });

    const pass1 = await hold.sweepProgress();
    expect(pass1).toEqual({ held: 0, returned: 0 });
    expect(branchHead).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledWith(c.worker.id, expect.objectContaining({ ticketId: t.id, reason: PLAN_APPROVAL_WAKE_REASON, note: expect.stringContaining(PLAN_APPROVAL_REFUSAL) }));
    const [after1] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(after1!.systemState).toBe("in_progress");
    expect(after1!.stateNote).toContain(PLAN_APPROVAL_REFUSAL);
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, PLAN_APPROVAL_REFUSED_KIND)))).toHaveLength(1);
    const msgs1 = await c.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, t.id));
    expect(msgs1).toHaveLength(1);
    expect(msgs1[0]!.text).toContain(PLAN_APPROVAL_REFUSAL);

    // Second sweep: skipped completely (no extra branchHead call, no second message/activity/wake).
    const pass2 = await hold.sweepProgress();
    expect(pass2).toEqual({ held: 0, returned: 0 });
    expect(branchHead).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, PLAN_APPROVAL_REFUSED_KIND)))).toHaveLength(1);
    expect(await c.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, t.id))).toHaveLength(1);

    // Once approved, the next sweep moves it cleanly into review.
    await c.db.update(tickets).set({ planApprovedAt: new Date() }).where(eq(tickets.id, t.id));
    const pass3 = await hold.sweepProgress();
    expect(pass3).toEqual({ held: 1, returned: 0 });
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("review");

    // 2. overlap-hold settleHeldBeforeReview: legacy blocked unapproved plan-first ticket tells once and does not repeat.
    const blocker = await c.ticket({ state: "review" });
    const held = await c.ticket({ planFirst: true, state: "blocked" });
    await c.db.insert(ticketDependencies).values({ blockedTicketId: held.id, blockerTicketId: blocker.id, until: "merged" });
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: held.id, kind: OVERLAP_HOLD_KIND, summary: "Held behind blocker", detail: { blockerIds: [blocker.id], files: ["src/a.ts"] } });
    const overlapWake = vi.fn(async () => ({ id: randomUUID(), outcome: "queued" }));
    expect(await settleHeldBeforeReview(c.db, async () => false, () => new Date(), { wake: overlapWake })).toEqual({ moved: 0, released: 0 });
    expect(overlapWake).toHaveBeenCalledTimes(1);
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, held.id), eq(activity.kind, PLAN_APPROVAL_REFUSED_KIND)))).toHaveLength(1);
    expect(await settleHeldBeforeReview(c.db, async () => false, () => new Date(), { wake: overlapWake })).toEqual({ moved: 0, released: 0 });
    expect(overlapWake).toHaveBeenCalledTimes(1);
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, held.id), eq(activity.kind, PLAN_APPROVAL_REFUSED_KIND)))).toHaveLength(1);

    // 3. overlap-return returnHeldToReview: legacy blocked unapproved ticket declines as plan_not_approved instead of move_lost.
    const ret = await c.ticket({ planFirst: true, state: "blocked" });
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: ret.id, kind: OVERLAP_HOLD_KIND, summary: "Held", detail: { blockerIds: [blocker.id], files: ["src/a.ts"] } });
    await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: c.project.id, ticketId: ret.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: TREE, state: "passed", priority: 1 });
    const returned = await returnHeldToReview(c.db, ret.id, {
      head: async () => HEAD,
      cleanWithMain: async () => ({ clean: true }),
      settle: async () => undefined,
    });
    expect(returned).toBe(false);
    const [declinedRow] = await c.db.select().from(activity).where(and(eq(activity.ticketId, ret.id), eq(activity.kind, OVERLAP_DECLINED_KIND)));
    expect((declinedRow!.detail as { why?: string }).why).toBe("plan_not_approved");

    // 4. signoff sweepSignedOffStuck: unapproved plan-first ticket with a standing sign-off tells once and does not repeat.
    const stuck = await c.ticket({ planFirst: true, risk: "high", state: "in_progress" });
    const past = new Date(Date.now() - 2 * 3_600_000);
    await c.db.update(tickets).set({ stateChangedAt: past }).where(eq(tickets.id, stuck.id));
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "approval",
      tier: "owner",
      status: "answered",
      question: "Approve and merge?",
      options: ["Approve and merge"],
      recommendedOption: "Approve and merge",
      answer: "Approve and merge",
      answeredAt: past,
      context: { type: "risk_review", ticketId: stuck.id, risk: "high", head: HEAD, signedOff: { head: HEAD, risk: "high", at: past.toISOString() } },
    });
    const headOf = vi.fn(async () => HEAD);
    const signoffWake = vi.fn(async () => ({ id: randomUUID(), outcome: "queued" }));
    expect(await sweepSignedOffStuck(c.db, { headOf, now: new Date(), graceMs: 30 * 60_000, wake: signoffWake })).toBe(0);
    expect(headOf).toHaveBeenCalledTimes(1);
    expect(signoffWake).toHaveBeenCalledTimes(1);
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, stuck.id), eq(activity.kind, PLAN_APPROVAL_REFUSED_KIND)))).toHaveLength(1);

    // Second sweep skips it without even reading headOf or waking again.
    expect(await sweepSignedOffStuck(c.db, { headOf, now: new Date(), graceMs: 30 * 60_000, wake: signoffWake })).toBe(0);
    expect(headOf).toHaveBeenCalledTimes(1);
    expect(signoffWake).toHaveBeenCalledTimes(1);
  });

  it("lets a ticket already in review with no approved plan still be approved and merged", async () => {
    const c = await setup();
    // Medium risk with planFirst manually on (no owner sign-off needed, code review lands it directly),
    // already in review when this rule goes live and with planApprovedAt still null.
    const t = await c.ticket({ planFirst: true, risk: "medium", state: "review" });
    await c.db.update(tickets).set({ branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]).toMatchObject({ systemState: "review", planFirst: true, planApprovedAt: null });

    await c.scheduler.onTicketReview(t.id, null);
    const [reqRow] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(reqRow).toBeTruthy();
    const res = await c.review.submit(t.id, { verdict: "approved", summary: "Looks good.", reviewer: "Reviewer", reviewerAgentId: reqRow!.reviewerAgentId ?? c.reviewer.id, companyId: c.company.id });
    expect(res.outcome).toBe("merged");
    const [after] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(after).toMatchObject({ systemState: "done", outcome: "completed", mergeCommit: MERGED, planApprovedAt: null });
  });

  it("refuses handing in a cancelled unapproved plan-first ticket (to review or completed) as CEO or assignee, while keeping note edits, reopening and owner moves working", async () => {
    const c = await setup({ listen: true });
    const ceoMcp = await c.mcp(c.ceo.id);
    const workerMcp = await c.mcp(c.worker.id);

    // 1. Cancel then move to review (code ticket): refused for both CEO and assignee before any check or diff.
    const code = await c.ticket({ planFirst: true, risk: "high", state: "in_progress" });
    await c.db.update(tickets).set({ branch: `bossman/${code.id}` }).where(eq(tickets.id, code.id));
    const c1 = await ceoMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: code.id, state: "done", outcome: "cancelled", summary: "Cancelled." } });
    expect(isError(c1), textOf(c1)).toBe(false);
    c.sent.length = 0;

    for (const caller of [ceoMcp, workerMcp]) {
      const r = await caller.callTool({ name: "set_ticket_state", arguments: { ticketId: code.id, state: "review", summary: "Finished." } });
      expect(isError(r)).toBe(true);
      expect(textOf(r)).toBe(PLAN_APPROVAL_REFUSAL);
    }
    expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, code.id))).toHaveLength(0);
    expect(c.sent.filter((cmd) => cmd.type === "workspace.diff" || cmd.type === "check.run")).toHaveLength(0);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, code.id)))[0]).toMatchObject({ systemState: "done", outcome: "cancelled" });

    // 2. Cancel then mark completed (no-code ticket): refused for both CEO and assignee.
    const noCode = await c.ticket({ planFirst: true, risk: "high", noCode: true, state: "in_progress" });
    const c2 = await ceoMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: noCode.id, state: "done", outcome: "cancelled", summary: "Cancelled." } });
    expect(isError(c2), textOf(c2)).toBe(false);

    for (const caller of [ceoMcp, workerMcp]) {
      const r = await caller.callTool({ name: "set_ticket_state", arguments: { ticketId: noCode.id, state: "done", outcome: "completed", summary: "Finished." } });
      expect(isError(r)).toBe(true);
      expect(textOf(r)).toBe(PLAN_APPROVAL_REFUSAL);
    }
    expect((await c.db.select().from(tickets).where(eq(tickets.id, noCode.id)))[0]).toMatchObject({ systemState: "done", outcome: "cancelled" });

    // 3. Note-only edit on a cancelled ticket passing no outcome still works and keeps outcome "cancelled".
    const noteEdit = await workerMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: noCode.id, state: "done", summary: "Clarified why it was cancelled." } });
    expect(isError(noteEdit), textOf(noteEdit)).toBe(false);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, noCode.id)))[0]).toMatchObject({ systemState: "done", outcome: "cancelled", stateNote: "Clarified why it was cancelled." });

    // 4. Reopening a cancelled ticket to backlog, ready or in_progress still works.
    for (const reopenTo of ["backlog", "ready", "in_progress"] as const) {
      const t = await c.ticket({ planFirst: true, risk: "high", state: "in_progress" });
      await ceoMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "done", outcome: "cancelled", summary: "Cancelled." } });
      // A reopen is a new start (BOS-4466): with a run still open elsewhere it would wait in Ready as the worker's Next up.
      await c.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.agentId, c.worker.id));
      const reopened =await ceoMcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: reopenTo, summary: `Reopened to ${reopenTo}.` } });
      expect(isError(reopened), textOf(reopened)).toBe(false);
      expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe(reopenTo);
    }

    // 5. Owner's own moves from done(cancelled) to review and to done(completed) still work.
    const rOwnerReview = await c.req("POST", `/api/tickets/${code.id}/state`, { state: "review" });
    expect(rOwnerReview.statusCode).toBe(200);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, code.id)))[0]!.systemState).toBe("review");

    const rOwnerDone = await c.req("PATCH", `/api/tickets/${noCode.id}`, { state: "done", outcome: "completed" });
    expect(rOwnerDone.statusCode).toBe(200);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, noCode.id)))[0]).toMatchObject({ systemState: "done", outcome: "completed" });

    await ceoMcp.close();
    await workerMcp.close();
  });
});
