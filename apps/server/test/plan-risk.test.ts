import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";

// Hoisted so it is set before review.ts reads it: a landing re-reads its queued check job this often (BOS-1503).
vi.hoisted(() => { process.env.BOSSMAN_CHECK_JOB_POLL_MS = "20"; });
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, deploys, deployTargets, runners, runs, settings, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { PLAN_REPAIR_DONE, repairOverwrittenPlansOnce } from "../src/services/plan-repair.js";
import { CHECK_JOBS, playQueue, QUEUE_PREPARED, type CheckAnswer } from "./helpers/queue-runner.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup(opts: { listen?: boolean; answers?: { verify?: (command: string) => unknown } } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  let base = "";
  if (opts.listen) {
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  }
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  // BOS-1503: a merge's checks are a queued job, which this fake runner runs with answers.verify.
  const ok = { ok: true, exitCode: 0, timedOut: false, output: "ok" };
  const queue = playQueue(built.checks, reg.runnerId, (command) => (opts.answers?.verify?.(command) as CheckAnswer | undefined) ?? ok);
  ctx = { close: async () => (queue.stop(), await built.app.close(), await close()) };
  built.runners.connect(reg.runnerId, (c) => {
    sent.push(c);
    if (c.type === "check.run") queue.run(c);
    // Landing first asks what changed; these tickets changed code.
    if (c.type === "workspace.diff") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "", truncated: false } }));
    if (c.type === "workspace.verify") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: opts.answers?.verify?.(c.command) ?? { ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 1 } }));
    if (c.type === "workspace.merge") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: c.phase === "prepare" ? QUEUE_PREPARED : { status: "merged", commit: "c".repeat(40) } }));
    if (c.type === "workspace.migrations") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { needed: false, reason: "No other branch uses this ticket's migration numbers." } }));
    return true;
  }, [CHECK_JOBS]);
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runner!, { seq: ++seq, at: new Date().toISOString(), event });
  const ticket = async (fields: Record<string, unknown>) => (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id, ...fields })).json() as { id: string };
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  return { ...built, db, req, company, ceo, worker, project, runner: runner!, sent, emit, ticket, mcp };
}

// BOS-3339: every plan opens with the planner's plain words, or the plan door sends it back.
const SUMMARY = "For the owner: Limit checks now hold up under a burst. You will notice fewer slow moments and nothing else.";
// BOS-3491 & BOS-4428: the outcome-first-design skill's Outcome line and at least two designs compared.
const DESIGNS = "Design A (chosen): sliding window in memory.\nDesign B (rejected): fixed bucket with burst spikes.";
const PLAN = `${SUMMARY}\n\nOutcome: When this works, the owner sees fewer slow moments under a burst.\n\n${DESIGNS}\n\n1. Read the limiter.\n2. Add the window test.`;
const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

describe("the plan door needs a plain-words summary (BOS-3339, DR-086)", () => {
  const present = async (c: Awaited<ReturnType<typeof setup>>, ticketId: string, detail: string, requestId: string) => {
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId, startedAt: new Date() });
    c.sent.length = 0;
    await c.emit({ type: "run.permission_request", runId, requestId, title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once"], detail });
    return runId;
  };

  it("sends a plan with no summary back to the agent with the reason, denies it and raises no card", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true });
    const runId = await present(c, t.id, "1. Read the limiter.\n2. Add the window test.", "n1");
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "approval"))).toHaveLength(0);
    // The agent reads why as its next turn, then the permission is denied so it stays in plan mode.
    expect(c.sent.map((x) => x.type)).toEqual(["run.message", "permission.decide"]);
    expect(c.sent[0]).toMatchObject({ runId, text: expect.stringContaining('no "For the owner:" paragraph') });
    expect((c.sent[0] as { text: string }).text).toContain("present the plan again with ExitPlanMode");
    expect(c.sent[1]).toMatchObject({ runId, requestId: "n1", verdict: "deny" });
    // Nothing is stored as the ticket's plan, and the CEO is not woken for a card that doesn't exist.
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.plan).toBeNull();
    expect((await c.db.select().from(wakes)).filter((w) => w.reason === "ceo reply")).toHaveLength(0);
  });

  it("refuses a summary that only repeats the title, is too long, or has a file name", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true });
    const cases: Array<[string, RegExp]> = [
      ["For the owner: Add rate limiting\n\n1. Do it.", /only repeats the ticket's title/],
      ["For the owner: Limits are checked. Bursts are caught. Slow moments go away. The owner sees fewer errors.\n\n1. Do it.", /too long/],
      ["For the owner: The limiter in limiter.ts now holds up under a burst, so you see fewer slow moments.\n\n1. Do it.", /engineer wording/],
    ];
    let n = 0;
    for (const [plan, why] of cases) {
      await present(c, t.id, plan, `n-bad-${++n}`);
      expect(c.sent[0], plan).toMatchObject({ type: "run.message", text: expect.stringMatching(why) });
      expect(c.sent[1]).toMatchObject({ type: "permission.decide", verdict: "deny" });
    }
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "approval"))).toHaveLength(0);
  });

  it("sends back a plan with a good summary but no Outcome line, naming the skill and the block's first lines (BOS-3491)", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true });
    const runId = await present(c, t.id, `${SUMMARY}\n\n1. Read the limiter.`, "o1");
    expect(c.sent.map((x) => x.type)).toEqual(["run.message", "permission.decide"]);
    const text = (c.sent[0] as { text: string }).text;
    expect(text).toContain('no line starting "Outcome:"');
    expect(text).toContain("outcome-first-design skill");
    expect(text).toContain("## Outcome check\nOutcome: When this works, the owner …");
    expect(text).toContain("present the plan again with ExitPlanMode");
    expect(c.sent[1]).toMatchObject({ runId, requestId: "o1", verdict: "deny" });
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "approval"))).toHaveLength(0);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.plan).toBeNull();
    // The ticket's history says what was missing, in plain words.
    const rows = await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "plan_summary_refused")));
    expect(rows.map((r) => r.summary)).toEqual([expect.stringContaining("no Outcome line")]);
    // The short form for a change the owner does not see is enough.
    await present(c, t.id, `${SUMMARY}\n\nOutcome: no visible change\n\n1. Read the limiter.`, "o2");
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "approval"))).toHaveLength(1);
  });

  it("sends back a plan that compares fewer than two designs, and lets a watch ticket or one-line fix through (BOS-4428)", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true });
    const runId = await present(c, t.id, `${SUMMARY}\n\nOutcome: When this works, the owner sees fewer slow moments.\n\n1. Read the limiter.`, "d1");
    expect(c.sent.map((x) => x.type)).toEqual(["run.message", "permission.decide"]);
    const text = (c.sent[0] as { text: string }).text;
    expect(text).toContain("compares fewer than two designs");
    expect(text).toContain("Single design: watch ticket");
    expect(text).toContain("Single design: one-line fix");
    expect(text).toContain("present the plan again with ExitPlanMode");
    expect(c.sent[1]).toMatchObject({ runId, requestId: "d1", verdict: "deny" });
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "approval"))).toHaveLength(0);
    const rows = await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "plan_summary_refused")));
    expect(rows.map((r) => r.summary)).toEqual([expect.stringContaining("compares fewer than two designs")]);
    // Stated way through for a one-line fix passes.
    await present(c, t.id, `${SUMMARY}\n\nOutcome: When this works, the owner sees fewer slow moments.\nSingle design: one-line fix\n\n1. Fix one line.`, "d2");
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "approval"))).toHaveLength(1);
  });

  it("flags a report-only Outcome on the card and tells the CEO to check it (BOS-4428)", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true });
    const reportPlan = `${SUMMARY}\n\nOutcome: When this works, the owner sees, on the Agents page and in one CEO card per affected agent, "this model is paid from X, which can't run it: pick Y".\n\n${DESIGNS}\n\n1. Add the card.`;
    await present(c, t.id, reportPlan, "r-warn");
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d).toBeTruthy();
    expect(d!.question).toContain("Check the Outcome line before approving");
    const ctx = d!.context as { outcomeLine?: string; outcomeWarning?: string };
    expect(ctx.outcomeLine).toContain("one CEO card per affected agent");
    expect(ctx.outcomeWarning).toMatch(/names a card/i);
    const [ceoWake] = (await c.db.select().from(wakes)).filter((w) => w.agentId === c.ceo.id);
    expect(ceoWake?.note).toContain("Outcome:");
    expect(ceoWake?.note).toContain("Check the Outcome line before approving");
    expect(ceoWake?.note).toContain("Keep planning");
  });

  it("raises the card with the summary stored on it, and tells the CEO the planner's words", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true });
    await present(c, t.id, PLAN, "n-ok");
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d).toBeTruthy();
    expect((d!.context as { ownerSummary?: string }).ownerSummary).toBe(SUMMARY.replace("For the owner: ", ""));
    // The plan itself still goes on the ticket whole, summary included.
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.plan).toBe(PLAN);
  });
});

describe("plan-first tickets (R40)", () => {
  it("start in plan mode; the plan goes to the CEO, feedback keeps the agent planning, approval lets it build", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true, state: "ready" });
    await c.db.delete(wakes);
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: t.id, reason: "assigned" });
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start")!;
    expect(start.mode).toBe("plan");
    expect(start.prompt).toContain("This ticket is plan-first");

    await c.db.delete(wakes);
    await c.emit({ type: "run.permission_request", runId: start.runId, requestId: "p1", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once", "allow_always", "reject_once"], detail: PLAN });
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d).toMatchObject({ tier: "ceo", question: `Approve Engineer's plan for "Add rate limiting"?`, options: ["Approve plan", "Keep planning"] });
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.plan).toBe(PLAN);
    // The CEO is woken to answer it.
    expect(await c.db.select().from(wakes)).toEqual([expect.objectContaining({ agentId: c.ceo.id, reason: "ceo reply" })]);

    c.sent.length = 0;
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Keep planning", note: "Cover the burst case too." });
    expect(c.sent.map((x) => x.type)).toEqual(["run.message", "permission.decide"]);
    expect(c.sent[0]).toMatchObject({ text: expect.stringContaining("Feedback: Cover the burst case too.") });
    expect(c.sent[1]).toMatchObject({ verdict: "deny" });

    await c.emit({ type: "run.permission_request", runId: start.runId, requestId: "p2", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once"], detail: `${PLAN}\n3. Burst case.` });
    const [d2] = await c.db.select().from(decisions).where(and(eq(decisions.kind, "approval"), eq(decisions.status, "open")));
    c.sent.length = 0;
    await c.req("POST", `/api/decisions/${d2!.id}/answer`, { answer: "Approve plan" });
    expect(c.sent).toEqual([{ type: "permission.decide", runId: start.runId, requestId: "p2", verdict: "allow" }]);
    const after = (await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(after.planApprovedAt).not.toBeNull();

    // The next run builds from the approved plan, without plan mode.
    await c.db.update(runs).set({ endedAt: new Date() });
    await c.db.delete(wakes);
    c.sent.length = 0;
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: t.id, reason: "continue" });
    await c.scheduler.tick();
    const next = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start")!;
    expect(next.mode).toBeUndefined();
    // BOS-4818: a session that ended while still in plan mode is told to leave it.
    expect(next.leavePlanMode).toBe(true);
    expect(start.leavePlanMode).toBeUndefined();
    expect([start.planWakes, next.planWakes]).toEqual([true, true]);
    expect(next.prompt).toContain("3. Burst case.");
  });

  it("BOS-371: a reviewer run is never started in plan mode, even on a ticket whose plan isn't approved", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true, state: "review" });
    await c.db.delete(wakes);
    await c.scheduler.wake({ agentId: c.ceo.id, ticketId: t.id, reason: "review requested" });
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start");
    expect(start).toBeDefined();
    expect(start!.mode).toBeUndefined();
  });

  it("BOS-371: a plan sent by a reviewer run goes to the CEO as the verdict, not to the owner as a plan card", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true, state: "review" });
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: t.id, origin: "review requested" });
    await c.db.delete(wakes);
    c.sent.length = 0;
    await c.emit({ type: "run.permission_request", runId, requestId: "r1", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once"], detail: "Security review: approved." });
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "approval"))).toEqual([]);
    expect(c.sent).toEqual([expect.objectContaining({ type: "permission.decide", requestId: "r1", verdict: "deny" })]);
    expect(await c.db.select().from(wakes)).toEqual([expect.objectContaining({ agentId: c.ceo.id, ticketId: t.id })]);
    // The reviewer's text never becomes the ticket's plan.
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.plan).toBeNull();
  });

  it("BOS-371: Keep planning on a later plan card leaves the approved plan approved and unchanged, and says so", async () => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true });
    const at = new Date("2026-11-02T23:15:00Z");
    await c.db.update(tickets).set({ plan: PLAN, planApprovedAt: at }).where(eq(tickets.id, t.id));
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: t.id });
    await c.emit({ type: "run.permission_request", runId, requestId: "k1", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once"], detail: `${SUMMARY}\n\nOutcome: no visible change.\n\nA different plan.` });
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    c.sent.length = 0;
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Keep planning" });
    const after = (await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(after.planApprovedAt).toEqual(at);
    expect(after.plan).toBe(PLAN);
    expect(c.sent[0]).toMatchObject({ type: "run.message", text: expect.stringContaining("earlier approved plan still stands") });
  });

  it("follows the risk level, with no checkbox: changing the risk before work starts turns it on or off", async () => {
    const c = await setup();
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Rework billing" })).json() as { id: string; planFirst: boolean };
    expect(t.planFirst).toBe(false);
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { risk: "high" })).json()).toMatchObject({ planFirst: true });
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { risk: null })).json()).toMatchObject({ planFirst: false });
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { risk: "critical" })).json()).toMatchObject({ planFirst: true });
    // Once work has started, a new risk level leaves plan mode as it is.
    await c.req("PATCH", `/api/tickets/${t.id}`, { state: "in_progress" });
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { risk: "low" })).json()).toMatchObject({ planFirst: true });
  });

  it.each(["Approve plan", "Keep planning"] as const)("BOS-4425: the approver answers the plan card without plan mode and the planner's plan stays (%s)", async (answer) => {
    const c = await setup();
    const t = await c.ticket({ planFirst: true, state: "ready" });
    await c.db.delete(wakes);
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: t.id, reason: "assigned" });
    await c.scheduler.tick();
    const planRun = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start")!;
    expect(planRun.mode).toBe("plan");
    await c.emit({ type: "run.permission_request", runId: planRun.runId, requestId: "p1", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once"], detail: PLAN });
    const [card] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.plan).toBe(PLAN);

    // The approver (the CEO) is woken in the reply lane on this ticket: not in plan mode, and not told to write a plan.
    expect((await c.db.select().from(wakes)).some((w) => w.agentId === c.ceo.id && w.ticketId === t.id)).toBe(true);
    c.sent.length = 0;
    await c.scheduler.tick();
    const ceoRun = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start" && x.agentId === c.ceo.id)!;
    expect(ceoRun).toBeDefined();
    expect(ceoRun.mode).toBeUndefined();
    expect(ceoRun.prompt).not.toContain("This ticket is plan-first");
    expect(ceoRun.prompt).not.toContain("ExitPlanMode");

    // Even if the approver's run reaches the plan door, its note is kept beside the plan, denied, and replaces neither the plan nor the card.
    c.sent.length = 0;
    const approverNote = `${SUMMARY}\n\nOutcome: no visible change (this run only answers a plan card).`;
    await c.emit({ type: "run.permission_request", runId: ceoRun.runId, requestId: "approver-note", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once"], detail: approverNote });
    expect(c.sent.map((x) => x.type)).toEqual(["run.message", "permission.decide"]);
    expect(c.sent[1]).toMatchObject({ requestId: "approver-note", verdict: "deny" });
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "approval"))).toHaveLength(1);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.plan).toBe(PLAN);
    const held = await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "plan_not_assignee")));
    expect(held).toHaveLength(1);
    expect((held[0]!.detail as { note: string }).note).toBe(approverNote);

    // Answering the plan card with either choice leaves the stored plan as the planner sent it.
    c.sent.length = 0;
    await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer });
    const after = (await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(after.plan).toBe(PLAN);
    expect(after.planApprovedAt === null).toBe(answer === "Keep planning");
  });

  it("BOS-4425: only the ticket's assignee can submit its plan, and approving a planner's card records that plan", async () => {
    const c = await setup({ listen: true });
    const t = await c.ticket({ planFirst: true });
    const ceo = await c.mcp(c.ceo.id);
    const refused = await ceo.callTool({ name: "submit_plan", arguments: { ticketId: t.id, plan: PLAN } });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toMatch(/Only the ticket's assignee/);
    expect(await c.db.select().from(decisions).where(eq(decisions.kind, "approval"))).toHaveLength(0);
    await ceo.close();

    // The planner's card still records the plan it was approved with even if the stored plan was replaced meanwhile.
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: t.id });
    await c.emit({ type: "run.permission_request", runId, requestId: "p1", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once"], detail: PLAN });
    const [card] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    await c.db.update(tickets).set({ plan: `${SUMMARY}\n\nOutcome: no visible change (an approver's note).` }).where(eq(tickets.id, t.id));
    await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Approve plan" });
    const after = (await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(after.plan).toBe(PLAN);
    expect(after.planApprovedAt).not.toBeNull();
  });

  it("BOS-4425: the one-time repair restores the planner's plan on tickets an approver's note replaced and names those it cannot", async () => {
    const c = await setup();
    const approvedAt = new Date("2026-12-17T10:00:00Z");
    const t1 = await c.ticket({ planFirst: true });
    await c.db.update(tickets).set({ plan: "Approver note", planApprovedAt: approvedAt }).where(eq(tickets.id, t1.id));
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "planner plan", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", raisedByAgentId: c.worker.id, status: "answered", answer: "Approve plan", createdAt: new Date("2026-12-17T09:00:00Z"), context: { type: "permission", plan: true, planText: PLAN, ticketId: t1.id } });
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "approver note", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", raisedByAgentId: c.ceo.id, status: "answered", answer: "Approve plan", createdAt: new Date("2026-12-17T09:30:00Z"), context: { type: "permission", plan: true, planText: "Approver note", ticketId: t1.id } });
    const t2 = await c.ticket({ planFirst: true });
    await c.db.update(tickets).set({ plan: "CEO note", planApprovedAt: approvedAt }).where(eq(tickets.id, t2.id));
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "plan?", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", raisedByAgentId: c.worker.id, status: "answered", answer: "Approve plan", createdAt: new Date("2026-12-17T09:00:00Z"), context: { type: "question", plan: true, ticketId: t2.id } });
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", question: "approver note", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", raisedByAgentId: c.ceo.id, status: "answered", answer: "Approve plan", createdAt: new Date("2026-12-17T09:30:00Z"), context: { type: "permission", plan: true, planText: "CEO note", ticketId: t2.id } });
    expect(await repairOverwrittenPlansOnce(c.db, () => {})).toEqual({ applied: true, restored: 1, unresolved: 1 });
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t1.id)))[0]!.plan).toBe(PLAN);
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t2.id)))[0]!.plan).toBe("CEO note");
    expect(await repairOverwrittenPlansOnce(c.db, () => {})).toEqual({ applied: false, restored: 0, unresolved: 0 });
    expect(await c.db.select().from(settings).where(eq(settings.key, PLAN_REPAIR_DONE))).toHaveLength(1);
  });

  it("puts high-risk plans, and the CEO's own, to the owner", async () => {
    const c = await setup();
    const high = await c.ticket({ planFirst: true, risk: "high" });
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: high.id });
    await c.emit({ type: "run.permission_request", runId, requestId: "h1", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once"], detail: PLAN });
    const ceoRun = randomUUID();
    await c.db.insert(runs).values({ id: ceoRun, companyId: c.company.id, agentId: c.ceo.id });
    // A rule that sends deletes to the CEO doesn't let the CEO approve its own. A delete is not a built-in
    // allow, so the rule fires (BOS-307, DR-001); a plain command would be allowed and raise no card.
    await c.req("POST", "/api/policy-rules", { companyId: c.company.id, name: "Deletes go to the CEO", match: { kinds: ["delete"], commandPattern: "restart" }, outcome: "ceo" });
    await c.emit({ type: "run.permission_request", runId: ceoRun, requestId: "c1", title: "Remove the restart script", kind: "delete", rawInput: { command: "rm restart.sh" }, optionKinds: ["allow_once"] });
    const rows = await c.db.select().from(decisions);
    expect(rows.map((r) => r.tier)).toEqual(["owner", "owner"]);
  });
});

describe("the CEO answers decisions put to it (R19)", () => {
  it("lists its company's CEO decisions with the plan, answers them, and can't answer for the owner", async () => {
    const c = await setup({ listen: true });
    const t = await c.ticket({ planFirst: true });
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: t.id });
    await c.emit({ type: "run.permission_request", runId, requestId: "p1", title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once"], detail: PLAN });
    const ceo = await c.mcp(c.ceo.id);
    const list = textOf(await ceo.callTool({ name: "decisions", arguments: { action: "list" } }));
    expect(list).toContain(`Engineer's plan for "Add rate limiting"`);
    expect(list).toContain("2. Add the window test.");
    const [d] = await c.db.select().from(decisions);
    expect(textOf(await ceo.callTool({ name: "decisions", arguments: { action: "answer", id: d!.id, answer: "Approve plan" } }))).toBe("Answered: Approve plan.");
    expect(c.sent.at(-1)).toMatchObject({ type: "permission.decide", verdict: "allow" });

    const worker = await c.mcp(c.worker.id);
    expect(textOf(await worker.callTool({ name: "decisions", arguments: { action: "list" } }))).toBe("No decisions are waiting for you.");
    await ceo.close();
    await worker.close();
  });
});

describe("risk tiers (R48)", () => {
  it("high-risk work runs the deeper check too, and the owner signs off what the CEO approved", async () => {
    const commands: string[] = [];
    const c = await setup({ answers: { verify: (cmd) => (commands.push(cmd), { ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 1 }) } });
    await c.req("PATCH", `/api/projects/${c.project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git", verifyCommand: "pnpm test" });
    await c.db.update((await import("../src/db/schema.js")).projects).set({ deepVerifyCommand: "pnpm test:e2e" });
    const t = await c.ticket({ risk: "high", state: "review" });
    const r = await c.review.submit(t.id, { verdict: "approved", reviewer: "CEO", reviewerAgentId: c.ceo.id });
    expect(r).toMatchObject({ verdict: "approved", outcome: "owner_review" });
    expect(c.sent.some((x) => x.type === "workspace.merge")).toBe(false);
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d!.question).toBe(`Merge "Add rate limiting"? CEO approved it, and it is rated high risk.`);

    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Approve and merge" });
    // The merge runs in the background on the owner's answer; its one queued job runs the deeper check after the project's.
    await vi.waitFor(async () => expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]).toMatchObject({ systemState: "done", mergeCommit: "c".repeat(40) }));
    expect(commands).toEqual([`export BOSSMAN_MERGE_BASE=${QUEUE_PREPARED.targetSha}; export BOSSMAN_FULL_CHECK_NEXT=1; pnpm test && pnpm test:e2e`]);
  });

  it("medium work skips the deeper check and merges on the CEO's approval", async () => {
    const commands: string[] = [];
    const c = await setup({ answers: { verify: (cmd) => (commands.push(cmd), { ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 1 }) } });
    await c.req("PATCH", `/api/projects/${c.project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git", verifyCommand: "pnpm test" });
    await c.db.update((await import("../src/db/schema.js")).projects).set({ deepVerifyCommand: "pnpm test:e2e" });
    const t = await c.ticket({ state: "review" });
    expect(await c.review.submit(t.id, { verdict: "approved", reviewer: "CEO", reviewerAgentId: c.ceo.id })).toMatchObject({ outcome: "merged" });
    expect(commands).toEqual([`export BOSSMAN_MERGE_BASE=${QUEUE_PREPARED.targetSha}; pnpm test`]);
  });

  it("high-risk work deploys to staging before production", async () => {
    const c = await setup();
    const t = await c.ticket({ risk: "critical" });
    const [staging] = await c.db.insert(deployTargets).values({ companyId: c.company.id, name: "staging", kind: "ssh", endpoint: "deploy@staging" }).returning();
    await c.db.insert(deployTargets).values({ companyId: c.company.id, name: "production", kind: "ssh", endpoint: "deploy@prod", isProduction: true });
    const actor = { companyId: c.company.id, agentId: c.worker.id };
    await expect(c.deploys.request(actor, { target: "production", ref: "v1.4.0", ticketId: t.id })).rejects.toThrow(
      "This ticket is rated critical risk, so v1.4.0 has to deploy to staging first. Deploy it to staging, then ask for production again.",
    );
    await c.db.insert(deploys).values({ companyId: c.company.id, targetId: staging!.id, ticketId: t.id, ref: "v1.4.0", status: "succeeded" });
    const ok = await c.deploys.request(actor, { target: "production", ref: "v1.4.0", ticketId: t.id });
    expect(ok.note).toMatch(/Waiting for the owner/);
  });
});
