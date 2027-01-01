// BOS-4735: an approved ticket that waits to merge merges by itself once the hold ends, so a system wake that asks its
// assignee for nothing is dropped with the hold named (BOS-4434, 21 Dec 2026: a run whose only output was "still held").
// Anything that asks someone to act still starts a run. Runs history says which hold, if any, a run started under.
// Real app, scheduler and review service; a fake runner takes the runs and answers the merge commands.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, projects, reviewHolds, reviewRequests, runners, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { CARRY_ON_NOTE } from "../src/services/check-wording.js";
import { unblockedNote } from "../src/services/decisions.js";
import { EVENT_ARRIVED_REASON, EVENT_CARD, EVENT_CHECK_FAILED, EVENT_REPLIED } from "../src/services/event-waits.js";
import { asksNothingWhileMergeHeld, WAITING_TO_MERGE_DROP } from "../src/services/merge-held-wakes.js";
import { lineEvent } from "../src/services/merge-line.js";
import { MISSED_REASON } from "../src/services/scheduler.js";
import { ASKED_ONCE, CARD_ANSWER, PLAN_APPROVED_NOTE } from "../src/services/wake-reasons.js";
import { clashOnSharedFiles, fakeTrialRunner } from "./helpers/trial-runner.js";

const HEAD = "b".repeat(40);
const DIFF = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Add rate limiting" }], files: [{ path: "src/limit.ts", added: 1, removed: 0 }], diff: "diff --git a/src/limit.ts b/src/limit.ts", truncated: false };

let ctx: Awaited<ReturnType<typeof setup>>;
/** How far the app's clock is ahead of the real one. */
let offset = 0;

async function setup() {
  offset = 0;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => new Date(Date.now() + offset) });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload?: object) => built.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const dev = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Other" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  /** What the runner answers to a merge; a test sets it before the merge is tried. */
  const state: { merge: unknown } = { merge: { status: "merged", commit: "c".repeat(40) } };
  built.runners.connect(reg.runnerId, (c) => {
    sent.push(c);
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") reply(DIFF);
    if (c.type === "workspace.carried") reply({ carried: [] });
    if (c.type === "workspace.verify") reply({ ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 5 });
    if (c.type === "workspace.merge") reply(state.merge);
    if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
    return true;
  }, ["carried-check", "instruction-checkout"]);
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runner!, { seq: ++seq, at: new Date().toISOString(), event });
  const mcp = async (agentId: string) => {
    const [live] = await db.insert(runs).values({ companyId: company.id, agentId, startedAt: new Date() }).returning();
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: live!.id });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  return { ...built, db, close, req, company, ceo, dev, other, project, sent, state, emit, mcp };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", branch: "bossman/x", risk: "low", ...over }).returning())[0]!;
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const approve = (id: string) => ctx.db.insert(reviewRequests).values({ ticketId: id, kind: "code", round: 1, status: "approved" });
const starts = () => ctx.sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start");

/** Dev's ticket, approved, that waits to merge until another ticket (BOS-style ref returned) is on main. */
async function heldTicket() {
  const blocker = await mk("Database clean-up", { assigneeAgentId: ctx.other.id });
  const t = await mk("Add rate limiting");
  await approve(t.id);
  await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: blocker.id, until: "merged" });
  await ctx.db.delete(wakes);
  return { t, blocker };
}

const queue = async (ticketId: string, reason: string, note: string) =>
  (await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: ctx.dev.id, ticketId, reason, note }).returning())[0]!;
const wakeRow = async (id: string) => (await ctx.db.select().from(wakes).where(eq(wakes.id, id)))[0]!;

/** Runs the queue once; the ticket's one waiting wake must start a run for Dev. Returns the wake's reason. */
async function startsOne(ticketId: string) {
  const before = starts().length;
  await ctx.scheduler.tick();
  const fresh = starts().slice(before);
  const mine = await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, ticketId), eq(wakes.agentId, ctx.dev.id)));
  expect(fresh, `wakes: ${JSON.stringify(mine.map((w) => [w.reason, w.status, w.statusReason]))}`).toHaveLength(1);
  const [run] = await ctx.db.select().from(runs).where(eq(runs.id, fresh[0]!.runId));
  expect(run).toMatchObject({ agentId: ctx.dev.id, ticketId });
  return { reason: mine.find((w) => w.runId === run!.id)!.reason, run: run! };
}

describe("a system wake that asks for nothing is dropped while the approved ticket waits to merge", () => {
  it.each([
    ["unblocked", '"Database types" is finished, so the ticket can go on.'],
    [EVENT_ARRIVED_REASON, "You asked to be woken when the named ticket to merge: the ticket merged. You were waiting to re-check: the order. Act on it now."],
    [MISSED_REASON, "This ticket is yours and nothing has happened on it."],
  ])('drops a queued "%s" wake, naming the hold', async (reason, note) => {
    const { t, blocker } = await heldTicket();
    const w = await queue(t.id, reason, note);
    await ctx.scheduler.tick();
    const after = await wakeRow(w.id);
    expect(after.status).toBe("dropped");
    expect(after.statusReason).toContain(WAITING_TO_MERGE_DROP);
    // The hold itself, by the blocker's ticket number.
    expect(after.statusReason).toMatch(new RegExp(`waits on \\S+-${blocker.number}\\)`));
    expect(starts()).toEqual([]);
    // The ticket's own history says why nobody came.
    const acts = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "wake_dropped")));
    expect(acts.map((a) => a.summary)).toEqual([expect.stringContaining(after.statusReason!)]);
  });

  it("names a reviewer's hold and the ticket's own quick check", async () => {
    const byReviewer = await mk("Held by its reviewer");
    await approve(byReviewer.id);
    await ctx.db.insert(reviewHolds).values({ ticketId: byReviewer.id, reviewerAgentId: ctx.other.id, reason: "After the demo", releaseAt: new Date(Date.now() + 7 * 86_400_000) });
    const byCheck = await mk("Still being checked");
    await approve(byCheck.id);
    await ctx.db.insert(checkJobs).values({ companyId: ctx.company.id, projectId: ctx.project.id, ticketId: byCheck.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: HEAD, state: "running" });
    const a = await queue(byReviewer.id, "unblocked", "A blocker finished.");
    const b = await queue(byCheck.id, "unblocked", "A blocker finished.");
    await ctx.scheduler.tick();
    expect(await wakeRow(a.id)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("held by Other: until ") });
    expect(await wakeRow(b.id)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("quick check") });
  });

  it("lets the same wake run when nothing holds the merge", async () => {
    const free = await mk("Approved, nothing in the way");
    await approve(free.id);
    await ctx.db.delete(wakes);
    await queue(free.id, "unblocked", "A blocker finished.");
    expect((await startsOne(free.id)).reason).toBe("unblocked");
  });

  it("does not take a ticket whose newest review round is still open for an approved one", async () => {
    const { t } = await heldTicket();
    await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", round: 2, status: "pending" });
    await queue(t.id, "unblocked", "A blocker finished.");
    expect((await startsOne(t.id)).reason).toBe("unblocked");
  });
});

describe("a wake that asks someone to act still starts a run on that same ticket", () => {
  it("an owner message", async () => {
    const { t } = await heldTicket();
    expect((await ctx.req("POST", `/api/tickets/${t.id}/messages`, { text: "Please also check the phone width" })).statusCode).toBe(201);
    expect((await startsOne(t.id)).reason).toBe("message");
  });

  it("a colleague's nudge", async () => {
    const { t } = await heldTicket();
    const other = await ctx.mcp(ctx.other.id);
    expect(textOf(await other.callTool({ name: "nudge", arguments: { agent: "Dev", ticketId: t.id, why: "does your limit cover uploads?" } }))).toMatch(/^Nudged/);
    await other.close();
    expect((await startsOne(t.id)).reason).toBe("nudge");
  });

  it("the answer to a card its assignee raised", async () => {
    const { t } = await heldTicket();
    const card = await ctx.decisions.raise({ companyId: ctx.company.id, agentId: ctx.dev.id, question: "Which limit should uploads have?", options: ["10 a minute", "60 a minute"], recommended: "10 a minute", blocksTicketId: t.id, triedFirst: "Read the docs" });
    await ctx.decisions.answer(card.id, "60 a minute");
    expect((await row(t.id)).systemState).toBe("review");
    // Card answers wait a few minutes for each other before the run starts.
    offset = 10 * 60_000;
    expect((await startsOne(t.id)).reason).toBe("decision answered");
  });

  it("the answer to a card somebody else raised, carried by an \"unblocked\" wake behind a long list of finished blockers", async () => {
    const { t } = await heldTicket();
    // Enough finished blockers to fill the note, which is cut to a fixed length: the answer has to survive the cut.
    for (let i = 0; i < 12; i++) {
      const done = await mk(`Finished blocker ${i} with a long title so that the list of them alone fills the whole note`, { systemState: "done", assigneeAgentId: ctx.other.id });
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: done.id, until: "done" });
    }
    const note = await unblockedNote(ctx.db, t.id, { question: "Which limit should uploads have?", answer: "60 a minute", raisedByAgentId: ctx.other.id });
    expect(note).toContain(`${CARD_ANSWER}60 a minute`);
    await queue(t.id, "unblocked", note!);
    expect((await startsOne(t.id)).reason).toBe("unblocked");
  });

  it("a request for changes", async () => {
    const { t } = await heldTicket();
    await ctx.review.sendBack(t.id, "Changes requested: the limit is off by one.", "Rex");
    expect((await startsOne(t.id)).reason).toBe("review");
  });

  it.each([
    ["a merge clash", { status: "conflicts", files: ["src/limit.ts"] }, "conflicts", "src/limit.ts"],
    ["a failed check", { status: "check_failed", command: "scripts/check-all.sh", result: { ok: false, exitCode: 1, timedOut: false, output: "src/limit.ts: boom", ms: 10 } }, "verify_failed", "boom"],
  ])("%s, found when the hold ends and the merge is tried", async (_name, merge, outcome, says) => {
    const { t, blocker } = await heldTicket();
    await ctx.db.update(projects).set({ repoUrl: "https://git.example.com/app/customer-app.git" }).where(eq(projects.id, ctx.project.id));
    ctx.state.merge = merge;
    await ctx.db.update(tickets).set({ mergeCommit: "e".repeat(40), mergedAt: new Date() }).where(eq(tickets.id, blocker.id));
    expect(await ctx.review.landOnce(t.id, "Reviewer")).toMatchObject({ outcome });
    const [w] = await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.agentId, ctx.dev.id)));
    expect(w!.note).toContain(says);
    expect((await startsOne(t.id)).reason).toBe(w!.reason);
  });

  it.each(["merge conflicts", "checks failed", "review", "decision answered", "message"])('a "%s" wake, even while the ticket is still held in review', async (reason) => {
    const { t } = await heldTicket();
    await queue(t.id, reason, "Something to act on.");
    expect((await startsOne(t.id)).reason).toBe(reason);
  });

  it("one waiting wake that joined a note with nothing to do and a note that asks something", async () => {
    const { t } = await heldTicket();
    await queue(t.id, EVENT_ARRIVED_REASON, `You asked to be woken when this ticket to change state: the ticket moved to review.\n\nYou asked to be woken when a reply from Other: Other ${EVENT_REPLIED}.`);
    expect((await startsOne(t.id)).reason).toBe(EVENT_ARRIVED_REASON);
  });
});

describe("what a wake asks (asksNothingWhileMergeHeld)", () => {
  it.each([
    ["unblocked", "A blocker finished.", true],
    ["unblocked", `The card was answered; ${CARD_ANSWER}yes`, false],
    ["unblocked", `${ASKED_ONCE}if it only needed the merge, change the link.`, false],
    [EVENT_ARRIVED_REASON, "the ticket merged", true],
    [EVENT_ARRIVED_REASON, "a check passed", true],
    [EVENT_ARRIVED_REASON, `Other ${EVENT_REPLIED}`, false],
    [EVENT_ARRIVED_REASON, `${EVENT_CARD}answered`, false],
    [EVENT_ARRIVED_REASON, EVENT_CHECK_FAILED, false],
    [MISSED_REASON, null, true],
    [MISSED_REASON, PLAN_APPROVED_NOTE, false],
    ["check due", CARRY_ON_NOTE, true],
    ["check due", "read the figures on the live page", false],
    ["assigned", null, false],
    ["chased", null, false],
    ["a reason added next year", null, false],
  ] as Array<[string, string | null, boolean]>)("%s / %s: %s", (reason, note, nothing) => {
    expect(asksNothingWhileMergeHeld(reason, note)).toBe(nothing);
  });
});

describe("runs history says whether the ticket was held when the run started", () => {
  it("none, before review and waiting to merge, each with the hold's words; nothing for a run with no ticket", async () => {
    // The before-review hold is made the way a move to review makes it: an approved ticket ahead changes the same file.
    await fakeTrialRunner(ctx.db, ctx.company.id, clashOnSharedFiles(ctx.db), ctx.runners as never);
    const ahead = await mk("Skip link", { diffFiles: ["src/page.tsx"], assigneeAgentId: ctx.other.id });
    await lineEvent(ctx.db, { id: ahead.id, companyId: ctx.company.id }, { event: "approved", by: "Reviewer" });
    const early = await mk("Chat header name", { diffFiles: ["src/page.tsx"] });
    await ctx.scheduler.onTicketReview(early.id, null);
    expect((await row(early.id)).reviewHeldAt).not.toBeNull();
    const { t: late, blocker } = await heldTicket();
    const free = await mk("Plain work", { systemState: "in_progress" });

    const runOn = async (ticketId: string) => {
      await ctx.scheduler.notify(ctx.dev.id, { ticketId, reason: "nudge", note: "Nudged by Other: how is this going?" });
      const { run } = await startsOne(ticketId);
      await ctx.emit({ type: "run.ended", runId: run.id, stopReason: "end_turn", error: null });
      return run.id;
    };
    const ids = { early: await runOn(early.id), late: await runOn(late.id), free: await runOn(free.id) };
    const [noTicket] = await ctx.db.insert(runs).values({ companyId: ctx.company.id, agentId: ctx.other.id, startedAt: new Date(), endedAt: new Date() }).returning();

    // The hold ends afterwards: the record is of the start, so it stays.
    await ctx.db.update(tickets).set({ mergeCommit: "e".repeat(40), mergedAt: new Date() }).where(eq(tickets.id, blocker.id));

    const ceo = await ctx.mcp(ctx.ceo.id);
    const hist = JSON.parse(textOf(await ceo.callTool({ name: "runs", arguments: { action: "history" } }))) as Array<{ id: string; holdAtStart: string | null; holdDetail: string | null }>;
    await ceo.close();
    const of = (id: string) => hist.find((r) => r.id === id);
    expect(of(ids.early)).toMatchObject({ holdAtStart: "before_review", holdDetail: expect.stringMatching(new RegExp(`-${ahead.number}\\b`)) });
    expect(of(ids.late)).toMatchObject({ holdAtStart: "waiting_to_merge", holdDetail: expect.stringMatching(new RegExp(`^waits on \\S+-${blocker.number}$`)) });
    expect(of(ids.free)).toMatchObject({ holdAtStart: "none", holdDetail: null });
    expect(of(noTicket!.id)).toMatchObject({ holdAtStart: null, holdDetail: null });
  });
});
