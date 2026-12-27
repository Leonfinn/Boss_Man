// BOS-1794: a check ticket split out of a merged ticket's after-merge criterion reports back when it closes.
// Before: BOS-1622 passed and BOS-1600 sat Blocked with that criterion "not reported" for two days, since nothing
// linked the two. On the old code create_ticket has no checksCriterion and closing the check writes and wakes nothing.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { checkTicketLine, DURATION_WATCH_NOT_OBSERVED, eventKey, readVerdicts, unreportedAfterMerge, WATCH_DAILY_CHECKS } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkTicketLinks, decisions, features, projects, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { workflowService } from "../src/services/workflow.js";
import { issueRunToken } from "../src/mcp.js";
import { appendLine, CHECK_REPORTED_REASON, checkTicketDoneRefusal, checkTicketVerdict, FOLD_FROM, LONG_WATCH_FROM, longWatchNote, openLongWatchChecks, parkWaitingChecks, splitStuckWatches, SPLIT_LATER_FROM } from "../src/services/after-merge-check-tickets.js";
import { reviewContext, type ReviewDeps } from "../src/services/review-ctx.js";
import { mergeHolds, mergeWaits } from "../src/services/review-holds.js";
import { EVENT_CHECK_END_FROM, eventCheckEndSweep, watchEndSweeps } from "../src/services/event-check-end.js";
import { openBlockers } from "../src/services/ticket-links.js";
import { wakeClass } from "../src/services/wake-classes.js";
import { wakeWatchers } from "../src/services/watch-triggers.js";
import { blockedSplit } from "../src/services/go-live-note.js";

const BEFORE = "Health check returns 200";
const LIVE = { text: "The update banner waits for a running merge check on the live server", after: "merge" as const };

describe("check ticket results: the rules", () => {
  it("the check line is read by its number, and a later verdict by the ticket's own author replaces it", () => {
    const line = checkTicketLine("BOS-12", 2, "pass", LIVE.text, "Check: banner waits, 1 pass");
    // One segment: no . ; or , that would split it, whatever the criterion or title held.
    expect(line).not.toMatch(/[.;,]/);
    expect(readVerdicts([BEFORE, LIVE], `1 pass. ${line}`).map((r) => r.verdict)).toEqual(["pass", "pass"]);
    expect(unreportedAfterMerge([BEFORE, LIVE], `1 pass. ${line}`)).toEqual([]);
    expect(readVerdicts([BEFORE, LIVE], `1 pass. ${line}. 2 fail: it showed the old wording`).map((r) => r.verdict)).toEqual(["pass", "fail"]);
    const failed = checkTicketLine("BOS-12", 2, "fail", LIVE.text, "Check");
    expect(readVerdicts([BEFORE, LIVE], `1 pass. ${failed}`).map((r) => r.verdict)).toEqual(["pass", "fail"]);
    // Its title's words don't count as a verdict for criterion 1.
    expect(readVerdicts([BEFORE, LIVE], checkTicketLine("BOS-12", 2, "pass", LIVE.text, "Health check returns 200 fail")).map((r) => r.verdict)).toEqual([null, "pass"]);
  });

  it("the check ticket's verdict: any fail fails, all pass passes, unreported says nothing; cancelled says nothing unless the watch end closed it", () => {
    const crit = ["Banner waits", "Wording matches"];
    expect(checkTicketVerdict({ outcome: "completed", acceptanceCriteria: crit, stateNote: "1 pass; 2 pass" })).toBe("pass");
    expect(checkTicketVerdict({ outcome: "completed", acceptanceCriteria: crit, stateNote: "1 pass; 2 fail: old text" })).toBe("fail");
    expect(checkTicketVerdict({ outcome: "completed", acceptanceCriteria: crit, stateNote: "1 pass" })).toBeNull();
    // BOS-1794: a check cancelled by hand records nothing, even with a pass or fail written on its note.
    expect(checkTicketVerdict({ outcome: "cancelled", acceptanceCriteria: crit, stateNote: "1 pass; 2 pass" })).toBeNull();
    expect(checkTicketVerdict({ outcome: "cancelled", acceptanceCriteria: crit, stateNote: "1 pass: saw it on the old build" })).toBeNull();
    expect(checkTicketVerdict({ outcome: "cancelled", acceptanceCriteria: crit, stateNote: "1 fail: old text" })).toBeNull();
    // BOS-4626: a check closed cancelled by the watch end keeps verdicts already reported, so a fail is not lost.
    expect(checkTicketVerdict({ outcome: "cancelled", acceptanceCriteria: crit, stateNote: "1 pass; 2 pass", watchEndClosed: true })).toBe("pass");
    expect(checkTicketVerdict({ outcome: "cancelled", acceptanceCriteria: crit, stateNote: "1 pass; 2 fail: old text", watchEndClosed: true })).toBe("fail");
    expect(checkTicketVerdict({ outcome: "cancelled", acceptanceCriteria: crit, stateNote: null, watchEndClosed: true })).toBeNull();
    expect(checkTicketVerdict({ outcome: "completed", acceptanceCriteria: [], stateNote: "all pass" })).toBeNull();
  });

  it("BOS-1867: a done close needs a numbered verdict for each of the check's own criteria, and the refusal shows the form", () => {
    const crit = ["Banner waits", "Wording matches"];
    // What QA wrote on BOS-1862: no numbered verdict, so nothing would reach the parent.
    const bare = checkTicketDoneRefusal(crit, "Pass: 79 GitHub runs, none failed", 2);
    expect(bare).toContain('"1 pass: <what you saw>; 2 pass: <what you saw>"');
    expect(bare).toContain('Not reported: "Banner waits", "Wording matches"');
    expect(bare).toContain("criterion 2 of another ticket");
    expect(bare).toContain("outcome cancelled");
    expect(checkTicketDoneRefusal(crit, "1 pass: 79 runs", 2)).toContain('Not reported: "Wording matches"');
    expect(checkTicketDoneRefusal(crit, "1 pass: 79 runs; 2 fail: old text", 2)).toBeNull();
    expect(checkTicketDoneRefusal(["Banner waits"], "1 pass: 79 GitHub runs", 1)).toBeNull();
    // BOS-2942: "Criterion 4 passed" is read as a numbered pass; a unnumbered word guess is refused, never read as fail.
    const red = ["Each red main run has its own fix ticket"];
    expect(checkTicketDoneRefusal(red, "Criterion 1 passed", 1)).toBeNull();
    expect(checkTicketDoneRefusal(red, "1 passed: two runs", 1)).toBeNull();
    expect(checkTicketDoneRefusal(red, "Each red main run has its own fix ticket, ok", 1)).toContain("Only guessed from other words");
    // BOS-3344: the criterion's own "red" restated is not a fail word any more, so BOS-2942's sentence no longer clashes.
    expect(checkTicketDoneRefusal(red, "Criterion 1 passed. Two red main runs each opened their own fix ticket", 1)).toBeNull();
    const clash = checkTicketDoneRefusal(red, "Criterion 1 passed. Two red main runs each opened their own fix ticket, one failed to", 1);
    expect(clash).toContain("another sentence of the summary reads as a fail");
    expect(clash).toContain('"1 pass: <what you saw>"');
    // No criteria: checkTicketVerdict can never pass, so the close is refused too.
    expect(checkTicketDoneRefusal([], "1 pass", 1)).toContain("no criteria of its own");
  });

  it("a long note gives way from the front, so the recorded line is never cut", () => {
    const line = checkTicketLine("BOS-12", 2, "pass", LIVE.text, "Check");
    const out = appendLine("x".repeat(3990), line);
    expect(out.length).toBeLessThanOrEqual(4000);
    expect(out.endsWith(line)).toBe(true);
    expect(appendLine(null, line)).toBe(line);
  });

  it("the wake is never dropped", () => {
    expect(wakeClass(CHECK_REPORTED_REASON)).toBe("waiting");
  });
});

let server: Awaited<ReturnType<typeof boot>>;
async function boot() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  return { built, db, close, base, cookie, companies: 0, clients: [] as Client[] };
}
beforeAll(async () => {
  server = await boot();
});
afterAll(async () => {
  await Promise.all(server.clients.map((c) => c.close()));
  await server.built.app.close();
  await server.close();
});

/** A company with a merged ticket, Blocked on its one after-merge criterion, assigned to Dev. */
async function setup() {
  const { built, db, base, cookie } = server;
  const req = (method: "POST", url: string, payload: unknown) => built.app.inject({ method, url, headers: { cookie }, payload: payload as object });
  const co = (await req("POST", "/api/companies", { name: `Check Co ${++server.companies}` })).json() as { company: { id: string }; ceo: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const [parent] = await db
    .insert(tickets)
    .values({ companyId: co.company.id, projectId: project.id, title: "Runner update banner", systemState: "watching", assigneeAgentId: dev.id, mergeCommit: "a".repeat(40), acceptanceCriteria: [BEFORE, LIVE], stateNote: "1 pass. Waiting for a merge check to run on the live server" })
    .returning();
  const agent = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: co.company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    server.clients.push(c);
    return c;
  };
  const create = async (as: string, args: Record<string, unknown>) => {
    const r = (await (await agent(as)).callTool({ name: "create_ticket", arguments: { title: "Check: banner waits for a merge", size: 1, noCode: true, project: "Customer app", ...args } })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: !!r.isError, id: /Created ticket ([0-9a-f-]{36})/.exec(r.content[0]!.text)?.[1] ?? null };
  };
  const setState = async (as: string, args: Record<string, unknown>) => {
    const r = (await (await agent(as)).callTool({ name: "set_ticket_state", arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: !!r.isError };
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const reportWakes = async () => db.select().from(wakes).where(and(eq(wakes.agentId, dev.id), eq(wakes.reason, CHECK_REPORTED_REASON)));
  const call = async (as: string, name: string, args: Record<string, unknown>) => {
    const r = (await (await agent(as)).callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: !!r.isError };
  };
  return { db, work: built.work, scheduler: built.scheduler, co, dev, other, project, parent: parent!, create, setState, call, row, reportWakes };
}

describe("check tickets: split out, then report back", () => {
  it("the parent's assignee splits out a check with no CEO step; the parent waits on it and it carries the criterion", async () => {
    const c = await setup();
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    expect(made.isError, made.text).toBe(false);
    expect(made.text).toContain("check for criterion 2");
    const check = await c.row(made.id!);
    expect(check.checksTicketId).toBe(c.parent.id);
    expect(check.checksCriterion).toBe(2);
    expect(check.acceptanceCriteria).toEqual([LIVE.text]);
    const deps = await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, c.parent.id));
    expect(deps.map((d) => [d.blockerTicketId, d.until])).toEqual([[check.id, "done"]]);
  });

  it("BOS-2563: a check made without saying noCode is no-code, so its assignee can close it; noCode false keeps it a code ticket", async () => {
    const c = await setup();
    const made = await c.create(c.dev.id, { noCode: undefined, checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    expect(made.isError, made.text).toBe(false);
    expect((await c.row(made.id!)).noCode).toBe(true);
    const code = await c.create(c.dev.id, { title: "Check that needs code", noCode: false, checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    expect(code.isError, code.text).toBe(false);
    expect((await c.row(code.id!)).noCode).toBe(false);
    const plain = await c.create(c.dev.id, { title: "A plain ticket", noCode: undefined });
    expect((await c.row(plain.id!)).noCode).toBe(false);
  });

  it("refuses someone else's ticket, a before-merge criterion and a criterion that isn't there", async () => {
    const c = await setup();
    const notMine = await c.create(c.other.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    expect(notMine.isError).toBe(true);
    expect(notMine.text).toMatch(/assignee, the CEO or a manager/);
    // The CEO may, for a ticket it doesn't hold.
    expect((await c.create(c.co.ceo.id, { title: "CEO split", checksCriterion: { ticket: c.parent.id, criterion: 2 } })).isError).toBe(false);
    const before = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 1 } });
    expect(before.isError).toBe(true);
    expect(before.text).toMatch(/only an after-merge criterion/);
    expect((await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 3 } })).text).toMatch(/no criterion 3/);
  });

  it("a pass is recorded on the parent's criterion with the check's ref, and the wake says it can close now, once", async () => {
    const c = await setup();
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    await c.db.update(tickets).set({ stateNote: "1 pass: the merge records show the update waited" }).where(eq(tickets.id, made.id!));
    await c.work.updateTicket(made.id!, { state: "done", outcome: "completed", overLimit: true });
    const check = await c.row(made.id!);
    const parent = await c.row(c.parent.id);
    expect(parent.stateNote).toMatch(new RegExp(`Check ticket [A-Z]+-${check.number} reported: 2 pass`));
    // The earlier note is kept, and the done gate now has nothing unreported.
    expect(parent.stateNote).toContain("1 pass");
    expect(unreportedAfterMerge(parent.acceptanceCriteria, parent.stateNote)).toEqual([]);
    const woke = await c.reportWakes();
    expect(woke).toHaveLength(1);
    expect(woke[0]!.ticketId).toBe(c.parent.id);
    expect(woke[0]!.note).toContain("reported pass");
    expect(woke[0]!.note).toContain("you can close it now");
    // A second done hook for the same close writes and wakes nothing more.
    await c.scheduler.onTicketDone(made.id!);
    expect(await c.reportWakes()).toHaveLength(1);
    expect((await c.row(c.parent.id)).stateNote).toBe(parent.stateNote);
    const acts = await c.db.select().from(activity).where(and(eq(activity.ticketId, c.parent.id), eq(activity.kind, "after_merge_check")));
    expect(acts).toHaveLength(1);
  });

  it("a fail is recorded as a fail, and the wake names the follow-up", async () => {
    const c = await setup();
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    await c.db.update(tickets).set({ stateNote: "1 fail: the update started while a merge check ran" }).where(eq(tickets.id, made.id!));
    await c.work.updateTicket(made.id!, { state: "done", outcome: "completed", overLimit: true });
    const parent = await c.row(c.parent.id);
    expect(readVerdicts(parent.acceptanceCriteria, parent.stateNote).map((r) => r.verdict)).toEqual(["pass", "fail"]);
    const [woke] = await c.reportWakes();
    expect(woke!.note).toContain("reported fail");
    expect(woke!.note).toContain("follow-up");
  });

  it("a cancelled check records nothing, and the wake says the criterion is still not reported", async () => {
    const c = await setup();
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    await c.work.updateTicket(made.id!, { state: "done", outcome: "cancelled", overLimit: true });
    const parent = await c.row(c.parent.id);
    expect(parent.stateNote).toBe(c.parent.stateNote);
    expect(unreportedAfterMerge(parent.acceptanceCriteria, parent.stateNote)).toEqual([LIVE.text]);
    const [woke] = await c.reportWakes();
    expect(woke!.note).toContain("cancelled");
    expect(woke!.note).toContain("still not reported");
  });

  it("with another after-merge criterion still open, the wake lists it instead of saying close", async () => {
    const c = await setup();
    const third = { text: "Owner sees the new wording on their phone", after: "merge" as const };
    await c.db.update(tickets).set({ acceptanceCriteria: [BEFORE, LIVE, third] }).where(eq(tickets.id, c.parent.id));
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    await c.db.update(tickets).set({ stateNote: "1 pass" }).where(eq(tickets.id, made.id!));
    await c.work.updateTicket(made.id!, { state: "done", outcome: "completed", overLimit: true });
    const [woke] = await c.reportWakes();
    expect(woke!.note).toContain(`Still not reported: "${third.text}"`);
    expect(woke!.note).not.toContain("close it now");
  });

  it("a check ticket made the old way, with no tie to a parent, closes as before and changes no parent", async () => {
    const c = await setup();
    const made = await c.create(c.dev.id, {});
    expect(made.isError, made.text).toBe(false);
    const check = await c.row(made.id!);
    expect(check.checksTicketId).toBeNull();
    await c.db.update(tickets).set({ stateNote: "1 pass" }).where(eq(tickets.id, made.id!));
    await c.work.updateTicket(made.id!, { state: "done", outcome: "completed", overLimit: true });
    expect((await c.row(made.id!)).systemState).toBe("done");
    const parent = await c.row(c.parent.id);
    expect(parent.stateNote).toBe(c.parent.stateNote);
    expect(parent.systemState).toBe("watching");
    expect(await c.reportWakes()).toEqual([]);
    const acts = await c.db.select().from(activity).where(and(eq(activity.ticketId, c.parent.id), eq(activity.kind, "after_merge_check")));
    expect(acts).toEqual([]);
  });

  it("BOS-1867: set_ticket_state refuses a bare \"Pass: …\" close of a linked check, then a numbered one closes and reports", async () => {
    const c = await setup();
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    await c.db.update(tickets).set({ assigneeAgentId: c.dev.id, systemState: "in_progress" }).where(eq(tickets.id, made.id!));
    const bare = await c.setState(c.dev.id, { ticketId: made.id!, state: "done", outcome: "completed", summary: "Pass: 79 GitHub runs, none failed" });
    expect(bare.isError, bare.text).toBe(true);
    expect(bare.text).toContain('"1 pass: <what you saw>"');
    expect(bare.text).toContain(`Not reported: "${LIVE.text}"`);
    expect((await c.row(made.id!)).systemState).toBe("in_progress");
    expect((await c.row(c.parent.id)).stateNote).toBe(c.parent.stateNote);
    const numbered = await c.setState(c.dev.id, { ticketId: made.id!, state: "done", outcome: "completed", summary: "1 pass: 79 GitHub runs, none failed" });
    expect(numbered.isError, numbered.text).toBe(false);
    expect((await c.row(made.id!)).systemState).toBe("done");
    expect((await c.row(c.parent.id)).stateNote).toMatch(/reported: 2 pass/);
  });

  it("BOS-3707: an outside watch moves to the check with its reason and its daily re-read", async () => {
    const c = await setup();
    await c.db.update(tickets).set({ watchingFor: "the owner's own panel", watchOutside: "a panel only the owner can open", liveAt: new Date() }).where(eq(tickets.id, c.parent.id));
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    await c.db.update(tickets).set({ assigneeAgentId: c.other.id, systemState: "watching" }).where(eq(tickets.id, made.id!));
    const closed = await c.setState(c.dev.id, { ticketId: c.parent.id, state: "done", summary: "1 pass; live since this morning" });
    expect(closed.isError, closed.text).toBe(false);
    const check = await c.row(made.id!);
    expect([check.watchingFor, check.watchOutside]).toEqual(["the owner's own panel", "a panel only the owner can open"]);
    expect(check.monitorNote).toBe("Daily re-read of your watch: the owner's own panel");
    // BOS-4173: the booked re-read carries the reason too, so its wake is not listed as one with no outside line.
    expect(check.monitorOutside).toBe("a panel only the owner can open");
    expect(check.monitorAt).not.toBeNull();
    expect(check.monitorMax).toBe(WATCH_DAILY_CHECKS);
    // The file shares one database, and later tests count what the watch-end sweep closes.
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, made.id!));
  });

  it("BOS-2417: a merged parent whose only unreported criterion is tied to an open check closes, and its watch moves to the check", async () => {
    const c = await setup();
    const [feat] = await c.db.insert(features).values({ companyId: c.co.company.id, title: "Board shows where work stands", status: "in_progress" }).returning();
    await c.db.update(tickets).set({ featureId: feat!.id, watchingFor: "a week of merge checks with no banner shown early", watchTrigger: "gate_ci_failed", liveAt: new Date() }).where(eq(tickets.id, c.parent.id));
    const featureRow = async () => (await workflowService(c.db).scorecard(c.co.company.id, 14)).features.find((f) => f.id === feat!.id);
    expect(await featureRow()).toMatchObject({ tasksDone: 0, tasksTotal: 1 });
    // Before the split the close is refused (BOS-1794's behaviour), and the refusal names the way out.
    const early = await c.setState(c.dev.id, { ticketId: c.parent.id, state: "done", summary: "1 pass; live since this morning" });
    expect(early.isError, early.text).toBe(true);
    expect(early.text).toContain(`Not reported: "${LIVE.text}"`);
    expect(early.text).toContain("checksCriterion");
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    await c.db.update(tickets).set({ assigneeAgentId: c.other.id, systemState: "watching" }).where(eq(tickets.id, made.id!));
    const closed = await c.setState(c.dev.id, { ticketId: c.parent.id, state: "done", summary: "1 pass; live since this morning" });
    expect(closed.isError, closed.text).toBe(false);
    const check = await c.row(made.id!);
    expect(closed.text).toMatch(new RegExp(`criterion 2 left to [A-Z]+-${check.number}`));
    expect(closed.text).toContain("watch moved to");
    const parent = await c.row(c.parent.id);
    expect(parent.systemState).toBe("done");
    expect(parent.outcome).toBe("completed");
    expect(parent.watchTrigger).toBeNull();
    // The feature no longer counts it as an open task.
    expect(await featureRow()).toMatchObject({ tasksDone: 1, tasksTotal: 1, tail: [] });
    expect([check.watchTrigger, check.watchingFor]).toEqual(["gate_ci_failed", "a week of merge checks with no banner shown early"]);
    // No follow-up for an unreported (not failed) criterion, and the check stays open with its tie.
    expect(check.systemState).toBe("watching");
    expect(check.checksTicketId).toBe(c.parent.id);
    // The trigger now wakes the check's assignee on the check, and not the finished parent's.
    const woken: Array<{ agentId: string; ticketId: string }> = [];
    const n = await wakeWatchers(c.db, async (agentId, input) => (woken.push({ agentId, ticketId: input.ticketId }), { status: "queued" }), "gate_ci_failed", "test run");
    expect(n).toBe(woken.length);
    expect(woken.filter((w) => w.ticketId === made.id || w.ticketId === c.parent.id)).toEqual([{ agentId: c.other.id, ticketId: made.id }]);
    // The board still shows the open check in "Merged, watching", not as stuck in Blocked.
    expect((await blockedSplit(c.db, c.co.company.id)).liveCheck).toBe(1);
    // The check's pass is still written on the done parent; nobody is woken for a run with nothing to do.
    await c.db.update(tickets).set({ stateNote: "1 pass: a week of checks, no banner early" }).where(eq(tickets.id, made.id!));
    await c.work.updateTicket(made.id!, { state: "done", outcome: "completed", overLimit: true });
    const after = await c.row(c.parent.id);
    expect(after.systemState).toBe("done");
    expect(after.stateNote).toMatch(/reported: 2 pass/);
    expect(await c.reportWakes()).toEqual([]);
    expect(await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.co.ceo.id), eq(wakes.reason, CHECK_REPORTED_REASON)))).toEqual([]);
  });

  it("BOS-2417: a fail reported on a parent already closed at go-live wakes the CEO, not the parent's assignee", async () => {
    const c = await setup();
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    const closed = await c.setState(c.dev.id, { ticketId: c.parent.id, state: "done", summary: "1 pass; live since this morning" });
    expect(closed.isError, closed.text).toBe(false);
    // Unassigned check: the reply says nobody is woken for it.
    expect(closed.text).toContain("has no assignee");
    await c.db.update(tickets).set({ stateNote: "1 fail: the banner showed while a merge check ran" }).where(eq(tickets.id, made.id!));
    await c.work.updateTicket(made.id!, { state: "done", outcome: "completed", overLimit: true });
    const parent = await c.row(c.parent.id);
    expect(readVerdicts(parent.acceptanceCriteria, parent.stateNote).map((r) => r.verdict)).toEqual(["pass", "fail"]);
    expect(await c.reportWakes()).toEqual([]);
    const ceo = await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.co.ceo.id), eq(wakes.reason, CHECK_REPORTED_REASON)));
    expect(ceo).toHaveLength(1);
    expect(ceo[0]!.ticketId).toBe(c.parent.id);
    expect(ceo[0]!.note).toContain("reported fail");
    expect(ceo[0]!.note).toContain("follow-up");
  });

  it("BOS-2417: an existing parent waiting on its check, with a watch, is left as it is until its assignee closes it", async () => {
    const c = await setup();
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    await c.db.update(tickets).set({ assigneeAgentId: c.other.id, systemState: "watching" }).where(eq(tickets.id, made.id!));
    await c.db.update(tickets).set({ watchingFor: "a week of merge checks", watchTrigger: "gate_ci_failed" }).where(eq(tickets.id, c.parent.id));
    // Nothing closes it or moves its watch by itself: the trigger still wakes the parent's assignee on the parent.
    const woken: Array<{ agentId: string; ticketId: string }> = [];
    await wakeWatchers(c.db, async (agentId, input) => (woken.push({ agentId, ticketId: input.ticketId }), { status: "queued" }), "gate_ci_failed", "test run");
    expect(woken.filter((w) => w.ticketId === made.id || w.ticketId === c.parent.id)).toEqual([{ agentId: c.dev.id, ticketId: c.parent.id }]);
    const parent = await c.row(c.parent.id);
    expect([parent.systemState, parent.watchTrigger]).toEqual(["watching", "gate_ci_failed"]);
    expect((await c.row(made.id!)).watchTrigger).toBeNull();
    // Both are in "Merged, watching", as before.
    expect((await blockedSplit(c.db, c.co.company.id)).liveCheck).toBe(2);
  });

  it("BOS-2417: the tie lets only merged work close, and a criterion with no check ticket still holds it", async () => {
    const c = await setup();
    const third = { text: "Owner sees the new wording on their phone", after: "merge" as const };
    await c.db.update(tickets).set({ acceptanceCriteria: [BEFORE, LIVE, third] }).where(eq(tickets.id, c.parent.id));
    await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    const held = await c.setState(c.dev.id, { ticketId: c.parent.id, state: "done", summary: "1 pass; live since this morning" });
    expect(held.isError).toBe(true);
    expect(held.text).toContain(`Not reported: "${third.text}"`);
    expect(held.text).not.toContain(LIVE.text);
    // Not merged: the tie doesn't count.
    await c.db.update(tickets).set({ acceptanceCriteria: [BEFORE, LIVE], mergeCommit: null }).where(eq(tickets.id, c.parent.id));
    const unmerged = await c.setState(c.dev.id, { ticketId: c.parent.id, state: "done", summary: "1 pass" });
    expect(unmerged.isError).toBe(true);
    expect(unmerged.text).toContain(`Not reported: "${LIVE.text}"`);
    expect((await c.row(c.parent.id)).systemState).toBe("watching");
  });

  it("BOS-1867: a linked check can still be cancelled with no verdict, and an unlinked ticket isn't held to the numbered form", async () => {
    const c = await setup();
    const linked = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    const plain = await c.create(c.dev.id, {});
    await c.db.update(tickets).set({ assigneeAgentId: c.dev.id, systemState: "in_progress" }).where(eq(tickets.id, linked.id!));
    await c.db.update(tickets).set({ assigneeAgentId: c.dev.id, systemState: "in_progress" }).where(eq(tickets.id, plain.id!));
    // Cancelling is the CEO's step.
    const cancelled = await c.setState(c.co.ceo.id, { ticketId: linked.id!, state: "done", outcome: "cancelled", summary: "Not needed: the parent was rescoped" });
    expect(cancelled.isError, cancelled.text).toBe(false);
    expect((await c.row(linked.id!)).systemState).toBe("done");
    const unlinked = await c.setState(c.dev.id, { ticketId: plain.id!, state: "done", outcome: "completed", summary: "Pass: 79 GitHub runs, none failed" });
    expect(unlinked.text).not.toContain("is the check for criterion");
  });
});

// BOS-2643: BOS-2302 and BOS-2298 merged within hours, then sat open 3 days on a "(checked after merge)" watch: the
// watchdog flagged them and the CEO cleared urgent marks. Boss Man now opens such a watch as its own check ticket when
// the build ticket is opened (or its criteria are set), so the build closes at go-live (BOS-2417) and the check reports.
describe("BOS-2643 / BOS-4460: a watch of a day or more is opened as its own check ticket at merge", () => {
  const WATCH = { text: "Over 3 days live, no main CI run is cancelled for a higher priority waiting request", after: "merge" as const };
  const ONCE = { text: "One go-live reading shows the new comment", after: "merge" as const };
  const checksOf = async (c: Awaited<ReturnType<typeof setup>>, id: string) => c.db.select().from(tickets).where(eq(tickets.checksTicketId, id));
  const mergeBuild = async (c: Awaited<ReturnType<typeof setup>>, id: string, commit = "b".repeat(40), at = new Date()) => {
    await c.db.update(tickets).set({ mergeCommit: commit, mergedAt: at, goLiveWait: "server" }).where(eq(tickets.id, id));
    return openLongWatchChecks(c.db, c.work, id, { byAgentId: null, onMerge: true });
  };

  it("create_ticket keeps the watch on the build; merging opens the check in Watching, the build closes at go-live and the check's pass lands on it", async () => {
    const c = await setup();
    const made = await c.create(c.co.ceo.id, { title: "Give each main commit its own CI group", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, WATCH, ONCE] });
    expect(made.isError, made.text).toBe(false);
    // BOS-4460: no check ticket while the build has not merged; the criterion stays on the build ticket.
    expect(made.text).not.toContain("needs a watch");
    expect(await checksOf(c, made.id!)).toEqual([]);
    expect((await c.row(made.id!)).acceptanceCriteria).toEqual([BEFORE, WATCH, ONCE]);
    expect(await openBlockers(c.db, made.id!)).toEqual([]);
    // The build merges: the check ticket is opened now, in Watching, with the build's assignee.
    const opened = await mergeBuild(c, made.id!);
    expect(opened).toHaveLength(1);
    const [check, ...more] = await checksOf(c, made.id!);
    expect(more).toEqual([]);
    expect([check!.checksCriterion, check!.assigneeAgentId, check!.systemState, check!.noCode]).toEqual([2, c.dev.id, "watching", true]);
    expect(check!.acceptanceCriteria).toEqual([WATCH.text]);
    expect(check!.title).toMatch(/^Watch for [A-Z]+-\d+ criterion 2: Over 3 days live/);
    expect(check!.body).toMatch(/when [A-Z]+-\d+ merged/);
    // One way only: the check waits on the build's close, and the build waits on nothing.
    const deps = await c.db.select().from(ticketDependencies);
    expect(deps.filter((d) => d.blockedTicketId === check!.id).map((d) => [d.blockerTicketId, d.until])).toEqual([[made.id, "done"]]);
    expect(deps.filter((d) => d.blockedTicketId === made.id)).toEqual([]);
    expect((await openBlockers(c.db, check!.id)).map((b) => b.kind)).toEqual(["ticket"]);
    // Once live, the build closes with only the tied watch left (BOS-2417), instead of sitting open for 3 days.
    await c.db.update(tickets).set({ systemState: "watching", goLiveWait: null, liveAt: new Date(), stateNote: "1 pass; 3 pass: the comment reads as merged" }).where(eq(tickets.id, made.id!));
    const closed = await c.setState(c.dev.id, { ticketId: made.id!, state: "done", summary: "1 pass; 3 pass: the comment reads as merged" });
    expect(closed.isError, closed.text).toBe(false);
    expect((await c.row(made.id!)).systemState).toBe("done");
    expect(await openBlockers(c.db, check!.id)).toEqual([]);
    // The watch ends: the check's pass is written on the build's criterion 2.
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, check!.id));
    const reported = await c.setState(c.dev.id, { ticketId: check!.id, state: "done", summary: "1 pass: no main run cancelled in 3 days" });
    expect(reported.isError, reported.text).toBe(false);
    expect((await c.row(made.id!)).stateNote).toMatch(/reported: 2 pass/);
  });

  it("update_ticket on an unmerged build opens no check (even after a cancelled check); merging opens it once and a short after-merge check stays on the build", async () => {
    const c = await setup();
    const made = await c.create(c.co.ceo.id, { title: "Make the workflow comment honest", noCode: false, assignee: "Dev" });
    expect(await checksOf(c, made.id!)).toEqual([]);
    const week = { text: "A week on, every skipped publish is followed by a published one", after: "merge" as const };
    const set = await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, acceptanceCriteria: [BEFORE, ONCE, week], reason: "criteria at assignment" });
    expect(set.isError, set.text).toBe(false);
    expect(set.text).not.toContain("needs a watch");
    expect(await checksOf(c, made.id!)).toEqual([]);
    // BOS-4460 regression (BOS-4456 / BOS-4457): editing an unmerged build whose earlier check was cancelled does not re-open one.
    await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Old cancelled check", systemState: "done", outcome: "cancelled", checksTicketId: made.id!, checksCriterion: 3, acceptanceCriteria: [week.text] });
    const edited = await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, acceptanceCriteria: [BEFORE, ONCE, week], reason: "tidy before merge" });
    expect(edited.isError, edited.text).toBe(false);
    expect((await checksOf(c, made.id!)).filter((x) => x.systemState !== "done")).toEqual([]);
    // Once the build merges, the check opens once; setting the criteria again opens no second check.
    await mergeBuild(c, made.id!);
    await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, acceptanceCriteria: [BEFORE, ONCE, week], reason: "same again" });
    const checks = (await checksOf(c, made.id!)).filter((x) => x.systemState !== "done");
    expect(checks.map((x) => [x.checksCriterion, x.assigneeAgentId])).toEqual([[3, c.dev.id]]);
  });

  it("an open ticket from before the change is left as it is: no sweep, and edits, moves and new criteria open nothing", async () => {
    const c = await setup();
    // A row as an older server left it: a code ticket with a 3-day watch and no check ticket, created before the change.
    const before = new Date(LONG_WATCH_FROM.getTime() - 3_600_000);
    const [old] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Old build with a watch", systemState: "ready", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, WATCH], createdAt: before }).returning();
    const edited = await c.call(c.co.ceo.id, "update_ticket", { ticketId: old!.id, title: "Old build with a watch (renamed)", body: "More detail", reason: "tidy" });
    expect(edited.isError, edited.text).toBe(false);
    const moved = await c.setState(c.dev.id, { ticketId: old!.id, state: "in_progress" });
    expect(moved.isError, moved.text).toBe(false);
    // The CEO's approval condition: even setting its criteria again changes nothing on a ticket from before.
    const reset = await c.call(c.co.ceo.id, "update_ticket", { ticketId: old!.id, acceptanceCriteria: [BEFORE, WATCH], reason: "criteria again" });
    expect(reset.isError, reset.text).toBe(false);
    expect(reset.text).not.toContain("needs a watch");
    expect(await checksOf(c, old!.id)).toEqual([]);
    expect((await c.row(old!.id)).acceptanceCriteria).toEqual([BEFORE, WATCH]);
  });

  it("nothing is opened for an unmerged ticket, a no-code ticket, a done one, a check ticket, or a watch checked before merge", async () => {
    const c = await setup();
    const base = { companyId: c.co.company.id, projectId: c.project.id, systemState: "ready" as const, assigneeAgentId: c.dev.id };
    const [unmerged] = await c.db.insert(tickets).values({ ...base, title: "Unmerged build", acceptanceCriteria: [WATCH] }).returning();
    const [noCode] = await c.db.insert(tickets).values({ ...base, title: "Research", noCode: true, acceptanceCriteria: [WATCH] }).returning();
    const [closed] = await c.db.insert(tickets).values({ ...base, title: "Merged and closed", systemState: "done", mergeCommit: "c".repeat(40), acceptanceCriteria: [WATCH] }).returning();
    const [aCheck] = await c.db.insert(tickets).values({ ...base, title: "A check", checksTicketId: c.parent.id, checksCriterion: 2, acceptanceCriteria: [WATCH] }).returning();
    const [inReview] = await c.db.insert(tickets).values({ ...base, title: "Review-time", mergeCommit: "d".repeat(40), acceptanceCriteria: [WATCH.text] }).returning();
    for (const t of [unmerged!, noCode!, closed!, aCheck!, inReview!]) expect(await openLongWatchChecks(c.db, c.work, t.id, { byAgentId: null })).toEqual([]);
    // Once a code ticket merges, the same call opens one, and a second call opens nothing more.
    const [feat] = await c.db.insert(features).values({ companyId: c.co.company.id, title: "Banner waits for merges", status: "in_progress" }).returning();
    const [build] = await c.db.insert(tickets).values({ ...base, title: "Build", featureId: feat!.id, mergeCommit: "e".repeat(40), acceptanceCriteria: [WATCH] }).returning();
    expect(await openLongWatchChecks(c.db, c.work, build!.id, { byAgentId: null })).toHaveLength(1);
    expect(await openLongWatchChecks(c.db, c.work, build!.id, { byAgentId: null })).toEqual([]);
    const [check] = await checksOf(c, build!.id);
    // BOS-2682: the check is a watch of live work, not new work on the feature, so it never joins the feature.
    expect(check!.featureId).toBeNull();
  });

  // BOS-2797 / BOS-4460: a criterion that waits on a future event opens its check at merge, tied back to the build.
  it("an after-merge criterion that waits on a future event opens its own check at merge, tied back to the build", async () => {
    const c = await setup();
    const EVENT = { text: "After the next beta release, a real image install shows the new-release note", after: "merge" as const };
    const made = await c.create(c.co.ceo.id, { title: "Show the new-release note", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, ONCE, EVENT] });
    expect(made.isError, made.text).toBe(false);
    expect(await checksOf(c, made.id!)).toEqual([]);
    const opened = await mergeBuild(c, made.id!);
    expect(longWatchNote(opened)).toContain('Criterion 3 needs a watch ("the next beta release")');
    const [check, ...more] = await checksOf(c, made.id!);
    expect(more).toEqual([]);
    expect([check!.checksCriterion, check!.assigneeAgentId, check!.systemState]).toEqual([3, c.dev.id, "watching"]);
    expect(check!.body).toContain("waits on a future event");
    const deps = await c.db.select().from(ticketDependencies);
    expect(deps.filter((d) => d.blockedTicketId === check!.id).map((d) => [d.blockerTicketId, d.until])).toEqual([[made.id, "done"]]);
  });

  it.each([
    ["on the next real server update", "On the next real server update, the update card closes by itself", "the next real server update"],
    ["one real install on x86 and ARM", "One real install on an x86 machine and an ARM machine starts from the published images", "One real install"],
  ])("%s opens its own check at merge; a one-time go-live reading stays on the build", async (_, text, phrase) => {
    const c = await setup();
    const READING = { text: "The live What's new page shows the entry", after: "merge" as const };
    const made = await c.create(c.co.ceo.id, { title: "Event build", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, READING, { text, after: "merge" }] });
    expect(made.isError, made.text).toBe(false);
    expect(await checksOf(c, made.id!)).toEqual([]);
    const opened = await mergeBuild(c, made.id!);
    expect(longWatchNote(opened)).toContain(`Criterion 3 needs a watch ("${phrase}")`);
    expect((await checksOf(c, made.id!)).map((x) => [x.checksCriterion, x.acceptanceCriteria])).toEqual([[3, [text]]]);
  });

  // BOS-2855: BOS-2778 and BOS-2779 each read the same 27 Nov wrap-up on "the next real update"; BOS-2847 repeated a
  // check already held. On the old code the second build opens a second check, and a follow-up is always opened.
  it("the event key: filler words, plurals and \"server\" before update don't count; a duration watch has none", () => {
    expect(eventKey("On the next real server update, the update card closes")).toBe("next update");
    expect(eventKey("After the next update, the banner is gone")).toBe("next update");
    expect(eventKey("The next live upgrade keeps the hold")).toBe("next update");
    expect(eventKey("After the next beta release, the note shows")).toBe("next beta release");
    expect(eventKey("After the next release, the note shows")).toBe("next release");
    expect(eventKey("The next runner rebuild keeps the cache")).toBe("next runner rebuild");
    expect(eventKey("One real install on x86 starts")).toBe("install");
    expect(eventKey("Over 3 days live, after the next release, nothing breaks")).toBeNull();
    expect(eventKey("The live page shows the entry")).toBeNull();
  });

  const UPDATE_A = { text: "On the next real server update, the update card closes by itself", after: "merge" as const };
  const UPDATE_B = { text: "After the next real update, the wrap-up note names the commit", after: "merge" as const };

  it("a second build waiting on the same event joins the open check at merge: one ticket, each build gets its own result", async () => {
    const c = await setup();
    const a = await c.create(c.co.ceo.id, { title: "Update card closes", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, UPDATE_A] });
    await mergeBuild(c, a.id!);
    const [check, ...none] = await checksOf(c, a.id!);
    expect(none).toEqual([]);
    const b = await c.create(c.co.ceo.id, { title: "Wrap-up names the commit", noCode: false, assignee: "Other", acceptanceCriteria: [BEFORE, ONCE, UPDATE_B] });
    expect(b.isError, b.text).toBe(false);
    const bOpened = await mergeBuild(c, b.id!);
    expect(longWatchNote(bOpened)).toContain(`already waits on that event, so Boss Man added it there`);
    expect(longWatchNote(bOpened)).toContain(check!.id);
    // No second check ticket: B's criterion 3 is criterion 2 of A's check, tied back to B.
    expect(await checksOf(c, b.id!)).toEqual([]);
    expect((await c.db.select().from(tickets).where(eq(tickets.projectId, c.project.id))).filter((x) => x.checksTicketId)).toHaveLength(1);
    const folded = await c.row(check!.id);
    expect(folded.acceptanceCriteria).toEqual([UPDATE_A.text, expect.stringMatching(/^For [A-Z]+-\d+ criterion 3, once [A-Z]+-\d+ is live: After the next real update/)]);
    expect((await c.db.select().from(checkTicketLinks).where(eq(checkTicketLinks.checkTicketId, check!.id))).map((l) => [l.ownCriterion, l.ticketId, l.criterion, l.appended])).toEqual([[2, b.id, 3, true]]);
    // The check holds links to both builds and stays in Watching, never Blocked.
    const deps = await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, check!.id));
    expect(deps.map((d) => [d.blockerTicketId, d.until]).sort()).toEqual([[a.id, "done"], [b.id, "merged"]].sort());
    expect(folded.systemState).toBe("watching");
    // Setting B's criteria again doesn't fold it twice or open a check.
    await c.call(c.co.ceo.id, "update_ticket", { ticketId: b.id, acceptanceCriteria: [BEFORE, ONCE, UPDATE_B], reason: "same again" });
    expect((await c.row(check!.id)).acceptanceCriteria).toHaveLength(2);
    expect(await checksOf(c, b.id!)).toEqual([]);
    // Both close at go-live: B's folded criterion is tied like the check's own.
    for (const [id, note] of [[a.id!, "1 pass"], [b.id!, "1 pass; 2 pass: the note reads as merged"]] as const) {
      await c.db.update(tickets).set({ systemState: "watching", goLiveWait: null, liveAt: new Date(), stateNote: note }).where(eq(tickets.id, id));
      const closed = await c.setState(c.co.ceo.id, { ticketId: id, state: "done", summary: note });
      expect(closed.isError, closed.text).toBe(false);
    }
    // The update comes: criterion 1 passes for A, criterion 2 fails for B. Each build gets its own.
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, check!.id));
    const refused = await c.setState(c.dev.id, { ticketId: check!.id, state: "done", summary: "1 pass: the card closed" });
    expect(refused.isError).toBe(true);
    const reported = await c.setState(c.dev.id, { ticketId: check!.id, state: "done", summary: "1 pass: the card closed; 2 fail: the note named no commit" });
    expect(reported.isError, reported.text).toBe(false);
    expect((await c.row(a.id!)).stateNote).toMatch(/reported: 2 pass/);
    expect((await c.row(a.id!)).stateNote).not.toMatch(/fail/);
    expect((await c.row(b.id!)).stateNote).toMatch(/reported: 3 fail/);
    // B closed at go-live, so its fail wakes the CEO (BOS-2417); A's pass wakes nobody.
    const ceoWakes = await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.co.ceo.id), eq(wakes.reason, CHECK_REPORTED_REASON)));
    expect(ceoWakes.map((w) => w.ticketId)).toEqual([b.id]);
  });

  it("a duration watch, another event or another project is never folded", async () => {
    const c = await setup();
    const WEEK = { text: "A week after the next release, no install has failed", after: "merge" as const };
    const a = await c.create(c.co.ceo.id, { title: "Build A", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, WEEK, UPDATE_A] });
    const b = await c.create(c.co.ceo.id, { title: "Build B", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, WEEK, { text: "After the next beta release, the note shows", after: "merge" }] });
    await mergeBuild(c, a.id!);
    await mergeBuild(c, b.id!);
    expect((await checksOf(c, a.id!)).map((x) => x.checksCriterion).sort()).toEqual([2, 3]);
    expect((await checksOf(c, b.id!)).map((x) => x.checksCriterion).sort()).toEqual([2, 3]);
    const other = await server.built.app.inject({ method: "POST", url: `/api/companies/${c.co.company.id}/projects`, headers: { cookie: server.cookie }, payload: { name: "Website" } });
    expect(other.statusCode, other.body).toBeLessThan(300);
    const w = await c.create(c.co.ceo.id, { title: "Build W", project: "Website", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, UPDATE_B] });
    expect(w.isError, w.text).toBe(false);
    await mergeBuild(c, w.id!);
    expect((await checksOf(c, w.id!)).map((x) => x.checksCriterion)).toEqual([2]);
    expect(await c.db.select().from(checkTicketLinks).where(inArray(checkTicketLinks.ticketId, [a.id!, b.id!, w.id!]))).toEqual([]);
  });

  it("a follow-up whose criterion an open check already carries is not opened, and is tied to that check", async () => {
    const c = await setup();
    const a = await c.create(c.co.ceo.id, { title: "Update card closes", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, UPDATE_A] });
    await mergeBuild(c, a.id!);
    const [check] = await checksOf(c, a.id!);
    // Another merged ticket left the same live check unreported and hands it on.
    const [t] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Earlier card fix", systemState: "blocked", assigneeAgentId: c.dev.id, mergeCommit: "d".repeat(40), liveAt: new Date(), acceptanceCriteria: [BEFORE, UPDATE_A], stateNote: "1 pass" }).returning();
    const before = (await c.db.select().from(tickets)).length;
    const closed = await c.setState(c.co.ceo.id, { ticketId: t!.id, state: "done", summary: "1 pass; 2 handed on", followUps: [{ title: "Re-check the card on the next update", assignee: "Dev", why: "Not seen live yet", criterion: 2 }] });
    expect(closed.isError, closed.text).toBe(false);
    expect(closed.text).toContain(`was not opened: open check ticket`);
    expect(closed.text).toContain(check!.id);
    expect((await c.db.select().from(tickets)).length).toBe(before);
    expect((await c.db.select().from(checkTicketLinks).where(eq(checkTicketLinks.checkTicketId, check!.id))).map((l) => [l.ownCriterion, l.ticketId, l.criterion, l.appended])).toEqual([[1, t!.id, 2, false]]);
    // The check's own criteria are unchanged, and its pass reaches both tickets.
    expect((await c.row(check!.id)).acceptanceCriteria).toEqual([UPDATE_A.text]);
    await c.db.update(tickets).set({ systemState: "blocked", liveAt: new Date() }).where(eq(tickets.id, a.id!));
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, check!.id));
    const reported = await c.setState(c.dev.id, { ticketId: check!.id, state: "done", summary: "1 pass: the card closed" });
    expect(reported.isError, reported.text).toBe(false);
    expect((await c.row(a.id!)).stateNote).toMatch(/reported: 2 pass/);
    expect((await c.row(t!.id)).stateNote).toMatch(/reported: 2 pass/);
    // A follow-up carrying a criterion no check holds is opened as before.
    const [u] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Other fix", systemState: "review", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, ONCE] }).returning();
    const handed = await c.setState(c.co.ceo.id, { ticketId: u!.id, state: "done", summary: "1 pass", followUps: [{ title: "Read the comment live", assignee: "Dev", why: "Needs go-live", criterion: 2 }] });
    expect(handed.text).toContain("Boss Man opened the follow-up");
  });

  it("a ticket stored before the change, with an event criterion, is left as it is", async () => {
    const c = await setup();
    const EVENT = { text: "After the next beta release, a real image install shows the note", after: "merge" as const };
    const before = new Date(LONG_WATCH_FROM.getTime() - 3_600_000);
    const [old] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Old build with an event", systemState: "ready", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, EVENT], createdAt: before }).returning();
    const reset = await c.call(c.co.ceo.id, "update_ticket", { ticketId: old!.id, acceptanceCriteria: [BEFORE, EVENT], reason: "criteria again" });
    expect(reset.isError, reset.text).toBe(false);
    expect(await checksOf(c, old!.id)).toEqual([]);
    expect((await c.row(old!.id)).acceptanceCriteria).toEqual([BEFORE, EVENT]);
  });

  it("a check ticket stored before the change is left as it is: a build on the same event opens its own check at merge", async () => {
    const c = await setup();
    const before = new Date(FOLD_FROM.getTime() - 3_600_000);
    const [build] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Older build", systemState: "blocked", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, UPDATE_A], createdAt: before }).returning();
    const [old] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Older check", systemState: "blocked", assigneeAgentId: c.dev.id, acceptanceCriteria: [UPDATE_A.text], checksTicketId: build!.id, checksCriterion: 2, createdAt: before }).returning();
    const b = await c.create(c.co.ceo.id, { title: "New build on the same update", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, UPDATE_B] });
    expect(b.isError, b.text).toBe(false);
    const opened = await mergeBuild(c, b.id!);
    expect(longWatchNote(opened)).not.toContain(old!.id);
    expect((await checksOf(c, b.id!)).map((x) => x.checksCriterion)).toEqual([2]);
    expect((await c.row(old!.id)).acceptanceCriteria).toEqual([UPDATE_A.text]);
    expect(await c.db.select().from(checkTicketLinks).where(eq(checkTicketLinks.checkTicketId, old!.id))).toEqual([]);
    expect(await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, old!.id))).toEqual([]);
  });

  // BOS-2863: an event check ends 7 days after go-live. Fails on the old code: there is no end, so the check stays open.
  describe("event check end date", () => {
    const EVENT = { text: "On the next real server update, the update card closes by itself", after: "merge" as const };
    const DURATION = { text: "Over 3 days live, no new stuck alerts appear", after: "merge" as const };
    const DAY = 86_400_000;

    async function mergedBuild(c: Awaited<ReturnType<typeof setup>>, criteria: Array<{ text: string; after: "merge" }>) {
      const made = await c.create(c.co.ceo.id, { title: "Event build", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, ...criteria] });
      expect(made.isError, made.text).toBe(false);
      const liveAt = new Date(Date.now() - 6.5 * DAY);
      await c.db.update(tickets).set({ mergeCommit: "d".repeat(40), mergedAt: liveAt, liveAt }).where(eq(tickets.id, made.id!));
      await openLongWatchChecks(c.db, c.work, made.id!, { byAgentId: null, onMerge: true });
      await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, made.id!));
      // Checks opened before the change keep today's behaviour; these are "new", whatever day the suite runs.
      await c.db.update(tickets).set({ createdAt: new Date(EVENT_CHECK_END_FROM.getTime() + 3_600_000) }).where(eq(tickets.checksTicketId, made.id!));
      return { made, liveAt };
    }
    const sweep = (c: Awaited<ReturnType<typeof setup>>, at: Date, woken: Array<{ agentId: string; reason: string; ticketId: string }>) =>
      eventCheckEndSweep(c.db, { now: () => at, notify: async (agentId, i) => void woken.push({ agentId, reason: i.reason, ticketId: i.ticketId }), close: (id, outcome, detail) => c.work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) }) });

    it("the watch note says the check ends 7 days after go-live", async () => {
      const c = await setup();
      const made = await c.create(c.co.ceo.id, { title: "Event build", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, EVENT] });
      const opened = await mergeBuild(c, made.id!);
      const note = longWatchNote(opened);
      expect(note).toContain("ends 7 days after go-live");
      expect(note).toContain("not observed in 7 days; covered by the merged tests");
    });

    it("warns the assignee once a day before the end, then closes it as not observed and writes the line on the build", async () => {
      const c = await setup();
      const { made, liveAt } = await mergedBuild(c, [EVENT]);
      const [check] = await checksOf(c, made.id!);
      await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, check!.id));
      const woken: Array<{ agentId: string; reason: string; ticketId: string }> = [];
      // Day 5: nothing yet.
      expect(await sweep(c, new Date(liveAt.getTime() + 5 * DAY), woken)).toEqual({ warned: 0, closed: 0 });
      // A day before the end: one warning, never repeated. (A first warning later than that moves the end, BOS-2962.)
      const warnAt = new Date(liveAt.getTime() + 6 * DAY);
      expect(await sweep(c, warnAt, woken)).toEqual({ warned: 1, closed: 0 });
      expect(await sweep(c, warnAt, woken)).toEqual({ warned: 0, closed: 0 });
      expect(woken).toEqual([{ agentId: c.dev.id, reason: "event check ending", ticketId: check!.id }]);
      expect(wakeClass("event check ending")).toBe("waiting");
      // Past the end: closed as completed, the result on the build's criterion, nothing reopens.
      expect(await sweep(c, new Date(liveAt.getTime() + 7 * DAY + 60_000), woken)).toEqual({ warned: 0, closed: 1 });
      const closed = await c.row(check!.id);
      expect([closed.systemState, closed.outcome]).toEqual(["done", "completed"]);
      const build = await c.row(made.id!);
      expect(build.stateNote).toContain("not observed in 7 days; covered by the merged tests");
      expect(build.stateNote).toMatch(/reported: 2 pass/);
      expect(build.systemState).toBe("done");
      expect(await sweep(c, new Date(liveAt.getTime() + 9 * DAY), woken)).toEqual({ warned: 0, closed: 0 });
    });

    // DR-080 (BOS-3108): a duration watch ends too, at the latest of its length + a day and 14 days after go-live.
    it("keeps a real reading the assignee already wrote, and ends a duration watch at its own end with a day's notice", async () => {
      const c = await setup();
      const { made, liveAt } = await mergedBuild(c, [EVENT, DURATION]);
      const checks = await checksOf(c, made.id!);
      expect(checks.map((x) => x.checksCriterion).sort()).toEqual([2, 3]);
      const event = checks.find((x) => x.checksCriterion === 2)!;
      const duration = checks.find((x) => x.checksCriterion === 3)!;
      await c.db.update(tickets).set({ systemState: "watching", stateNote: "1 pass: saw it on the 3 Dec update" }).where(eq(tickets.id, event.id));
      await c.db.update(tickets).set({ systemState: "watching" }).where(eq(tickets.id, duration.id));
      // BOS-4626: the event check's reading is already reported, so at its end Boss Man closes it and keeps its line.
      expect(await sweep(c, new Date(liveAt.getTime() + 8 * DAY), [])).toEqual({ warned: 0, closed: 1 });
      const eventClosed = await c.row(event.id);
      expect([eventClosed.systemState, eventClosed.outcome]).toEqual(["done", "completed"]);
      expect(eventClosed.stateNote).toBe("1 pass: saw it on the 3 Dec update");
      // "Over 3 days live": its own end is 4 days after go-live, but the 14-day floor holds it, so nothing at 12 days.
      expect(await sweep(c, new Date(liveAt.getTime() + 12 * DAY), [])).toEqual({ warned: 0, closed: 0 });
      // A day before the 14-day end: warned once; past it: closed with the duration line, which is not a fail.
      expect(await sweep(c, new Date(liveAt.getTime() + 13 * DAY + 60_000), [])).toEqual({ warned: 1, closed: 0 });
      expect(await sweep(c, new Date(liveAt.getTime() + 15 * DAY), [])).toEqual({ warned: 0, closed: 1 });
      expect((await c.row(duration.id)).systemState).toBe("done");
      expect((await c.row(duration.id)).stateNote).toBe(`1 pass: ${DURATION_WATCH_NOT_OBSERVED}`);
      expect((await c.row(made.id!)).stateNote).toMatch(/reported: 3 pass/);
    });

    // BOS-2934 changed this: a check from before BOS-2863 now gets an end too (it was never closed or warned before).
    it("a check stored before the change, past its 7 days, gets a day's notice and is warned before it closes", async () => {
      const c = await setup();
      const { made, liveAt } = await mergedBuild(c, [EVENT]);
      const [check] = await checksOf(c, made.id!);
      const old = new Date(EVENT_CHECK_END_FROM.getTime() - 3_600_000);
      await c.db.update(tickets).set({ systemState: "blocked", createdAt: old, watchUntil: new Date(liveAt.getTime() + 2 * DAY) }).where(eq(tickets.id, check!.id));
      const woken: Array<{ agentId: string; reason: string; ticketId: string }> = [];
      const at = new Date(liveAt.getTime() + 30 * DAY);
      expect(await sweep(c, at, woken)).toEqual({ warned: 1, closed: 0 });
      expect(woken.map((w) => w.ticketId)).toEqual([check!.id]);
      expect((await c.row(check!.id)).watchUntil?.toISOString()).toBe(new Date(at.getTime() + DAY).toISOString());
      expect(await sweep(c, new Date(at.getTime() + DAY + 60_000), woken)).toEqual({ warned: 0, closed: 1 });
      expect((await c.row(check!.id)).systemState).toBe("done");
    });

    // BOS-2962: a date passed with no warning first gets a day's notice instead of closing on the spot.
    it("an author's earlier end date wins, and a build not yet live has no end", async () => {
      const c = await setup();
      const { made, liveAt } = await mergedBuild(c, [EVENT]);
      const [check] = await checksOf(c, made.id!);
      await c.db.update(tickets).set({ systemState: "blocked", watchUntil: new Date(liveAt.getTime() + 2 * DAY) }).where(eq(tickets.id, check!.id));
      // First seen a day after its date: warned, the end moved a day on, then closed.
      const seen = new Date(liveAt.getTime() + 3 * DAY);
      expect(await sweep(c, seen, [])).toEqual({ warned: 1, closed: 0 });
      expect((await c.row(check!.id)).watchUntil?.toISOString()).toBe(new Date(seen.getTime() + DAY).toISOString());
      expect(await sweep(c, new Date(seen.getTime() + DAY + 60_000), [])).toEqual({ warned: 0, closed: 1 });
      const c2 = await setup();
      const made2 = await c2.create(c2.co.ceo.id, { title: "Not live yet", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, EVENT] });
      await c2.db.update(tickets).set({ mergeCommit: "f".repeat(40), mergedAt: liveAt, goLiveWait: "server" }).where(eq(tickets.id, made2.id!));
      await openLongWatchChecks(c2.db, c2.work, made2.id!, { byAgentId: null, onMerge: true });
      const farFuture = new Date(liveAt.getTime() + 30 * DAY);
      expect(await sweep(c2, farFuture, [])).toEqual({ warned: 0, closed: 0 });
      expect(made2.isError).toBe(false);
    });

    // BOS-2855 with BOS-2863: a folded check ends with the last build it holds, and each build reads its own pass.
    it("a check another build was folded into ends 7 days after the later go-live and reports to both builds", async () => {
      const c = await setup();
      const { made, liveAt } = await mergedBuild(c, [EVENT]);
      const [check] = await checksOf(c, made.id!);
      await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, check!.id));
      const second = await c.create(c.co.ceo.id, { title: "Second build on the same update", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, { text: "On the next update, the card shows the new wording", after: "merge" }] });
      // Merged and waiting for go-live: folds into the open check, and the check has no end until the second build goes live.
      await c.db.update(tickets).set({ mergeCommit: "e".repeat(40), mergedAt: liveAt, goLiveWait: "server" }).where(eq(tickets.id, second.id!));
      const secondOpened = await openLongWatchChecks(c.db, c.work, second.id!, { byAgentId: null, onMerge: true });
      expect(longWatchNote(secondOpened)).toContain(check!.id);
      expect(longWatchNote(secondOpened)).toContain("of the last build it holds");
      // Past the first build's end, the second not live yet: no end.
      const firstEnd = new Date(liveAt.getTime() + 7 * DAY + 60_000);
      expect(await sweep(c, firstEnd, [])).toEqual({ warned: 0, closed: 0 });
      const liveB = new Date(liveAt.getTime() + 3 * DAY);
      await c.db.update(tickets).set({ goLiveWait: null, liveAt: liveB, systemState: "done" }).where(eq(tickets.id, second.id!));
      expect(await sweep(c, firstEnd, [])).toEqual({ warned: 0, closed: 0 });
      // BOS-2962: nothing closes unwarned: warned a day before (a full day's notice, so the end stays put), then closed.
      expect(await sweep(c, new Date(liveB.getTime() + 6 * DAY), [])).toEqual({ warned: 1, closed: 0 });
      expect(await sweep(c, new Date(liveB.getTime() + 7 * DAY + 60_000), [])).toEqual({ warned: 0, closed: 1 });
      for (const id of [made.id!, second.id!]) {
        const b = await c.row(id);
        expect(b.stateNote).toMatch(/reported: 2 pass/);
        expect(b.stateNote).toContain("not observed in 7 days; covered by the merged tests");
      }
    });
  });
});

// BOS-3016: criteria set after merge were never split (openLongWatchChecks returned nothing for a merged build, and a
// merged build is marked no-code for its live checks), so BOS-2925 and BOS-2884 sat Blocked holding their features.
describe("BOS-3016: a watch set after merge gets its own check, and builds left stuck get one once", () => {
  const WATCH = { text: "Over 3 days live, no main CI run is cancelled for a higher priority waiting request", after: "merge" as const };
  const sweepDeps = (c: Awaited<ReturnType<typeof setup>>) => ({ notify: async () => undefined, close: (id: string, outcome?: "completed" | "cancelled", detail?: Record<string, unknown>) => c.work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) }) });

  it("update_ticket on a merged build opens the check, which waits for the build's close; the sweep closes the live build and frees it", async () => {
    const c = await setup();
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, c.parent.id));
    const set = await c.call(c.co.ceo.id, "update_ticket", { ticketId: c.parent.id, acceptanceCriteria: [BEFORE, WATCH], reason: "the watch was added after merge" });
    expect(set.isError, set.text).toBe(false);
    expect(set.text).toContain('Criterion 2 needs a watch ("Over 3 days live")');
    expect(set.text).toContain("waits on this ticket's close");
    const [check, ...more] = await c.db.select().from(tickets).where(eq(tickets.checksTicketId, c.parent.id));
    expect(more).toEqual([]);
    // DR-080: the build has merged, so its new check is watching (still linked to the build's close).
    expect([check!.checksCriterion, check!.assigneeAgentId, check!.systemState]).toEqual([2, c.dev.id, "watching"]);
    expect(check!.body).toContain("after its merge");
    const deps = await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, check!.id));
    expect(deps.map((d) => [d.blockerTicketId, d.until])).toEqual([[c.parent.id, "done"]]);
    // Held while the build is open: "until merged" would already be over and start the watch before go-live.
    expect((await openBlockers(c.db, check!.id)).map((b) => b.kind)).toEqual(["ticket"]);
    await c.db.update(tickets).set({ stateNote: "1 pass", liveAt: new Date(), mergedAt: new Date() }).where(eq(tickets.id, c.parent.id));
    await watchEndSweeps(c.db, sweepDeps(c));
    expect((await c.row(c.parent.id)).systemState).toBe("done");
    expect(await openBlockers(c.db, check!.id)).toEqual([]);
  });

  it("a merged build's criterion already reported gets no check", async () => {
    const c = await setup();
    await c.db.update(tickets).set({ acceptanceCriteria: [BEFORE, WATCH], stateNote: "1 pass; 2 pass: three days, none cancelled" }).where(eq(tickets.id, c.parent.id));
    expect(await openLongWatchChecks(c.db, c.work, c.parent.id, { byAgentId: null })).toEqual([]);
  });

  // The four stuck tickets, with their own words. Only BOS-2803's wording is one the split rule reads as a watch; the
  // other three are left to BOS-2962's 7-day end (changing the wording rule is out of scope on BOS-3016).
  const SHAPES = {
    "BOS-2925": { criteria: ["Removes dangling images", "A removal failure is logged", "No hand step for the owner", { text: "On the live host, docker system df shows images and their reclaimable size falling after the first update, and not growing over the following 3 days.", after: "merge" as const }], note: "1 pass; 2 pass; 3 pass. 4 is checked after merge on the live host." },
    "BOS-2884": { criteria: ["A host-deployer test case", { text: "On the live host, the first deployer change after this one goes in after Approve with no hand step, and Settings shows the deployer script matching the repo", after: "merge" as const }], note: "1 pass. Criterion 2 is checked after go-live on the live host." },
    "BOS-2803": { criteria: ["The guide removes labelled containers first", { text: "On the next release, the install test's removal check passes on both architectures", after: "merge" as const }], note: "1 pass. Criterion 2 can only be read after the next release; watching for it." },
    "BOS-2934": { criteria: ["Test: an old event watch gets an end", { text: 'Within 48 h of go-live, the "watching" count on the live board is lower than the 28 Nov 11:00 UTC count and is not rising day on day (read from the board, fact: board counts)', after: "merge" as const }], note: "1 pass. 2 not yet reported: needs 48 h live." },
  };

  it("the one-time pass splits a merged build Blocked only on a watch, logs it, closes it once live, and never runs twice", async () => {
    const c = await setup();
    const at = new Date("2026-11-28T10:00:00Z");
    const seed = async (title: string, v: Partial<typeof tickets.$inferInsert>) => (await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title, systemState: "blocked", assigneeAgentId: c.dev.id, mergeCommit: "e".repeat(40), noCode: true, createdAt: at, ...v }).returning())[0]!;
    const made: Record<string, string> = {};
    for (const [name, s] of Object.entries(SHAPES)) made[name] = (await seed(`${name} shape`, { acceptanceCriteria: s.criteria, stateNote: s.note, ...(name === "BOS-2803" ? { liveAt: at, mergedAt: at } : {}) })).id;
    const EVENT = { text: "After the next beta release, a real image install shows the note", after: "merge" as const };
    // Left alone: another after-merge criterion unreported too (not "only" a watch), a failed one, an open card,
    // a check that was cancelled, and a build created after the change (its paths split it already).
    const other = await seed("Also a one-time reading", { acceptanceCriteria: [BEFORE, EVENT, { text: "The live page shows the note", after: "merge" }], stateNote: "1 pass" });
    const failed = await seed("A failed check", { acceptanceCriteria: [BEFORE, EVENT, { text: "The live page shows the note", after: "merge" }], stateNote: "1 pass; 3 fail: no note" });
    const cancelled = await seed("Check cancelled", { acceptanceCriteria: [BEFORE, EVENT], stateNote: "1 pass" });
    await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Cancelled check", systemState: "done", outcome: "cancelled", checksTicketId: cancelled.id, checksCriterion: 2, acceptanceCriteria: [EVENT.text], createdAt: at });
    const later = await seed("Created after the change", { acceptanceCriteria: [BEFORE, EVENT], stateNote: "1 pass", createdAt: new Date(SPLIT_LATER_FROM.getTime() + 3_600_000) });
    const carded = await seed("Waiting on an owner card", { acceptanceCriteria: [BEFORE, EVENT], stateNote: "1 pass" });
    await c.db.insert(decisions).values({ companyId: c.co.company.id, kind: "question", question: "Did the install show the note?", options: ["Yes", "No"], recommendedOption: "Yes", context: { type: "question", ticketId: carded.id } });
    const lines: string[] = [];
    const touched = await splitStuckWatches(c.db, c.work, { log: (l) => lines.push(l) });
    expect(touched.map((x) => x.ticketId)).toEqual([made["BOS-2803"]]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(made["BOS-2803"]);
    expect(lines[0]).toContain(touched[0]!.checks[0]!);
    const [check] = await c.db.select().from(tickets).where(eq(tickets.checksTicketId, made["BOS-2803"]!));
    expect([check!.checksCriterion, check!.assigneeAgentId, check!.systemState]).toEqual([2, c.dev.id, "watching"]);
    for (const id of [made["BOS-2925"], made["BOS-2884"], made["BOS-2934"], other.id, failed.id, later.id, carded.id]) expect(await c.db.select().from(tickets).where(eq(tickets.checksTicketId, id!))).toEqual([]);
    expect(await c.db.select().from(tickets).where(and(eq(tickets.checksTicketId, cancelled.id), eq(tickets.systemState, "blocked")))).toEqual([]);
    // Once: a second pass touches nothing, even after the new check is cancelled.
    await c.db.update(tickets).set({ systemState: "done", outcome: "cancelled" }).where(eq(tickets.id, check!.id));
    expect(await splitStuckWatches(c.db, c.work, { log: (l) => lines.push(l) })).toEqual([]);
    expect(lines).toHaveLength(1);
    await c.db.update(tickets).set({ systemState: "watching", outcome: null }).where(eq(tickets.id, check!.id));
    // The build is live with only its check left, so the sweep closes it and the check is free to start.
    await watchEndSweeps(c.db, sweepDeps(c));
    expect((await c.row(made["BOS-2803"]!)).systemState).toBe("done");
    expect(await openBlockers(c.db, check!.id)).toEqual([]);
  });
});

// BOS-3036: BOS-3017's 12:11 UTC criteria edit on 29 Nov opened BOS-3020/3021 beside BOS-3018/3019 for the same watches.
// On the old code the reorder below opens two more checks and leaves the first two on numbers that now mean other words.
describe("BOS-3036: replacing a build's criteria keeps its checks, matched by their words", () => {
  const WATCH = { text: "Over 3 days live, no main CI run is cancelled for a higher priority waiting request", after: "merge" as const };
  const WEEK = { text: "A week on, every skipped publish is followed by a published one", after: "merge" as const };
  const NEW_WEEK = { text: "A week on, the nightly run has not failed once", after: "merge" as const };
  const checksOf = async (c: Awaited<ReturnType<typeof setup>>, id: string) => c.db.select().from(tickets).where(eq(tickets.checksTicketId, id));

  it("a reorder moves each check to its criterion's new number and opens none; a removed one is cancelled with the reason", async () => {
    const c = await setup();
    const made = await c.create(c.co.ceo.id, { title: "Publish every skipped release", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, WATCH, WEEK] });
    expect(made.isError, made.text).toBe(false);
    await c.db.update(tickets).set({ mergeCommit: "b".repeat(40), mergedAt: new Date() }).where(eq(tickets.id, made.id!));
    await openLongWatchChecks(c.db, c.work, made.id!, { byAgentId: null, onMerge: true });
    const first = await checksOf(c, made.id!);
    const idOf = (n: number) => first.find((x) => x.checksCriterion === n)!.id;
    const [watchCheck, weekCheck] = [idOf(2), idOf(3)];

    // Reordered, with the words' case and spacing changed a little: no new check, each follows its words.
    const re = await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, acceptanceCriteria: [{ ...WEEK, text: `  ${WEEK.text.toUpperCase()} ` }, BEFORE, WATCH], reason: "renumbered" });
    expect(re.isError, re.text).toBe(false);
    expect(re.text).not.toContain("needs a watch");
    expect(re.text).toContain(`(${watchCheck}) has the same words at criterion 3, so it now reports there (was 2)`);
    const after = await checksOf(c, made.id!);
    expect(after.map((x) => [x.id, x.checksCriterion, x.systemState]).sort()).toEqual([[watchCheck, 3, "watching"], [weekCheck, 1, "watching"]].sort());
    const w = await c.row(watchCheck);
    expect(w.title).toMatch(/^Watch for [A-Z]+-\d+ criterion 3: Over 3 days live/);
    expect(w.body).toMatch(/Boss Man writes it on criterion 3 of [A-Z]+-\d+/);
    expect(w.body).not.toMatch(/criterion 2 of/);

    // The week watch is removed and a new one added: its check is cancelled with the reason, the 3-day one moves to 2,
    // and only the new watch gets a new check.
    const cut = await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, acceptanceCriteria: [BEFORE, WATCH, NEW_WEEK], reason: "week watch dropped" });
    expect(cut.isError, cut.text).toBe(false);
    expect(cut.text).toContain(`its check ticket`);
    expect(cut.text).toContain(`(${weekCheck}) was closed as cancelled`);
    expect(cut.text).toContain('Criterion 3 needs a watch ("A week on")');
    const gone = await c.row(weekCheck);
    expect([gone.systemState, gone.outcome, gone.checksCriterion]).toEqual(["done", "cancelled", null]);
    expect(gone.stateNote).toContain("was removed or is no longer checked after merge");
    const open = (await checksOf(c, made.id!)).filter((x) => x.systemState !== "done");
    expect(open.map((x) => [x.checksCriterion, x.acceptanceCriteria]).sort()).toEqual([[2, [WATCH.text]], [3, [NEW_WEEK.text]]].sort());
    expect(open.find((x) => x.checksCriterion === 2)!.id).toBe(watchCheck);
    // The cancel reports nothing back and wakes nobody: its old number now means other words.
    expect(await c.reportWakes()).toEqual([]);
    expect((await c.row(made.id!)).stateNote ?? "").not.toMatch(/reported/);

    // A watch turned into a before-merge check counts as removed too.
    const before = await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, acceptanceCriteria: [BEFORE, WATCH.text, NEW_WEEK], reason: "checked in review now" });
    expect(before.isError, before.text).toBe(false);
    expect([(await c.row(watchCheck)).systemState, (await c.row(watchCheck)).outcome]).toEqual(["done", "cancelled"]);
  });

  it("a folded criterion's link follows its words, two links of one check can swap, and a removed one lets go", async () => {
    const c = await setup();
    const UPDATE_A = { text: "On the next real server update, the update card closes by itself", after: "merge" as const };
    const UPDATE_B = { text: "After the next real update, the wrap-up note names the commit", after: "merge" as const };
    const UPDATE_C = { text: "After the next update, the old banner is gone", after: "merge" as const };
    const a = await c.create(c.co.ceo.id, { title: "Update card closes", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, UPDATE_A] });
    await c.db.update(tickets).set({ mergeCommit: "a".repeat(40), mergedAt: new Date() }).where(eq(tickets.id, a.id!));
    await openLongWatchChecks(c.db, c.work, a.id!, { byAgentId: null, onMerge: true });
    const [check] = await checksOf(c, a.id!);
    const b = await c.create(c.co.ceo.id, { title: "Wrap-up names the commit", noCode: false, assignee: "Other", acceptanceCriteria: [BEFORE, UPDATE_B, UPDATE_C] });
    expect(b.isError, b.text).toBe(false);
    await c.db.update(tickets).set({ mergeCommit: "b".repeat(40), mergedAt: new Date() }).where(eq(tickets.id, b.id!));
    await openLongWatchChecks(c.db, c.work, b.id!, { byAgentId: null, onMerge: true });
    const links = async () => (await c.db.select().from(checkTicketLinks).where(eq(checkTicketLinks.ticketId, b.id!))).map((l) => [l.ownCriterion, l.criterion]).sort();
    expect(await links()).toEqual([[2, 2], [3, 3]]);
    // Swapped: (check, build, criterion) is unique, so a plain one-by-one update would clash here.
    const swap = await c.call(c.co.ceo.id, "update_ticket", { ticketId: b.id, acceptanceCriteria: [BEFORE, UPDATE_C, UPDATE_B], reason: "renumbered" });
    expect(swap.isError, swap.text).toBe(false);
    expect(await links()).toEqual([[2, 3], [3, 2]]);
    expect(await checksOf(c, b.id!)).toEqual([]);
    expect((await c.row(check!.id)).acceptanceCriteria).toHaveLength(3);
    // B's wrap-up criterion is removed: its link goes, the shared check stays open for A and B's other criterion.
    const cut = await c.call(c.co.ceo.id, "update_ticket", { ticketId: b.id, acceptanceCriteria: [BEFORE, UPDATE_C], reason: "wrap-up dropped" });
    expect(cut.isError, cut.text).toBe(false);
    expect(cut.text).toContain(`no longer reports to this ticket`);
    expect(await links()).toEqual([[3, 2]]);
    expect((await c.row(check!.id)).systemState).toBe("watching");
    // A's own criterion removed: its check also holds B's, so it stays open on its old number for the CEO to decide.
    const keep = await c.call(c.co.ceo.id, "update_ticket", { ticketId: a.id, acceptanceCriteria: [BEFORE], reason: "update card dropped" });
    expect(keep.isError, keep.text).toBe(false);
    expect(keep.text).toContain("was left open: ask the CEO whether to cancel it");
    expect([(await c.row(check!.id)).systemState, (await c.row(check!.id)).checksCriterion]).toEqual(["watching", 2]);
  });
});

// BOS-4278: BOS-2886's criteria list was cut from 7 linked criteria to 2, and the links stayed at their old numbers:
// closing with "1 pass; 2 pass" wrote a false pass on the old position 2 (BOS-2931 c4) and none on BOS-3937 c5.
describe("BOS-4278: replacing a check ticket's own criteria moves or drops its links by their words", () => {
  const sourceCrit = (n: number) => ({ text: `Live source ${n} shows the new wording`, after: "merge" as const });
  const seedCheck = async () => {
    const c = await setup();
    const sources = [];
    for (const n of [1, 2, 3]) {
      const [s] = await c.db
        .insert(tickets)
        .values({ companyId: c.co.company.id, projectId: c.project.id, title: `Source ${n}`, systemState: "watching", assigneeAgentId: c.dev.id, mergeCommit: "b".repeat(40), acceptanceCriteria: [sourceCrit(n)] })
        .returning();
      sources.push(s!);
    }
    const made = await c.create(c.dev.id, { title: "Check three live sources", checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    expect(made.isError, made.text).toBe(false);
    await c.db.update(tickets).set({ acceptanceCriteria: [sourceCrit(1).text, sourceCrit(2).text, sourceCrit(3).text], systemState: "in_progress" }).where(eq(tickets.id, made.id!));
    for (const [i, s] of sources.entries()) {
      await c.db.insert(checkTicketLinks).values({ checkTicketId: made.id!, ownCriterion: i + 1, ticketId: s.id, criterion: 1, appended: false });
    }
    return { c, made, sources };
  };
  const linksOf = async (c: Awaited<ReturnType<typeof setup>>, checkId: string) =>
    (await c.db.select().from(checkTicketLinks).where(eq(checkTicketLinks.checkTicketId, checkId))).map((l) => [l.ownCriterion, l.ticketId]).sort();

  it("keeps old criteria 1 and 3 by their words and drops 2, so closing writes the passes on sources 1 and 3 only", async () => {
    const { c, made, sources } = await seedCheck();
    const re = await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, acceptanceCriteria: [sourceCrit(1).text, sourceCrit(3).text], reason: "cut to the two live ones" });
    expect(re.isError, re.text).toBe(false);
    expect(await linksOf(c, made.id!)).toEqual([[1, sources[0]!.id], [2, sources[2]!.id]]);
    expect(re.text).toContain(`has the same words at criterion 2 of this check`);
    expect(re.text).toContain(`Criterion 2 of this check is gone`);
    expect(re.text).toContain(`was told that this check no longer reports it`);

    const closed = await c.setState(c.dev.id, { ticketId: made.id, state: "done", outcome: "completed", summary: "1 pass: saw source 1; 2 pass: saw source 3" });
    expect(closed.isError, closed.text).toBe(false);
    const one = await c.row(sources[0]!.id);
    const three = await c.row(sources[2]!.id);
    expect(readVerdicts(one.acceptanceCriteria, one.stateNote).map((r) => r.verdict)).toEqual(["pass"]);
    expect(readVerdicts(three.acceptanceCriteria, three.stateNote).map((r) => r.verdict)).toEqual(["pass"]);
    expect(one.stateNote).toContain(`reported: 1 pass`);
    expect(three.stateNote).toContain(`reported: 1 pass`);
    expect(three.stateNote).toMatch(/Check ticket [A-Z]+-\d+ reported: 1 pass/);
    const two = await c.row(sources[1]!.id);
    expect(readVerdicts(two.acceptanceCriteria, two.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(two.stateNote).not.toMatch(/\b[1-9] (pass|fail)\b/);
  });

  it("tells the source of a removed criterion its check was removed, with no pass or fail", async () => {
    const { c, made, sources } = await seedCheck();
    const re = await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, acceptanceCriteria: [sourceCrit(1).text, sourceCrit(3).text], reason: "cut to the two live ones" });
    expect(re.isError, re.text).toBe(false);
    const two = await c.row(sources[1]!.id);
    expect(two.stateNote).toContain("no longer reports criterion 1 of this ticket");
    expect(two.stateNote).toContain("recorded no result");
    expect(readVerdicts(two.acceptanceCriteria, two.stateNote).map((r) => r.verdict)).toEqual([null]);
    const acts = await c.db.select().from(activity).where(and(eq(activity.ticketId, sources[1]!.id), eq(activity.kind, "after_merge_check")));
    expect(acts.some((a) => a.summary.includes("no longer reports criterion 1"))).toBe(true);
    // A reorder keeps the link on the criterion with the same words, not its old position.
    const swap = await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, acceptanceCriteria: [sourceCrit(3).text, sourceCrit(1).text], reason: "swapped order" });
    expect(swap.isError, swap.text).toBe(false);
    expect(await linksOf(c, made.id!)).toEqual([[1, sources[2]!.id], [2, sources[0]!.id]]);
  });
});

describe("BOS-3886: a check ticket that waits on another ticket waits in Backlog, not Blocked", () => {
  it("create_ticket checksCriterion with waitsOn on an unmerged ticket: Backlog with the link; a plain waitsOn ticket waits in Backlog too (BOS-3890)", async () => {
    const c = await setup();
    const [build] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Unmerged build", systemState: "in_progress", assigneeAgentId: c.other.id }).returning();
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 }, waitsOn: build!.id });
    expect(made.isError, made.text).toBe(false);
    const check = await c.row(made.id!);
    expect(check.systemState).toBe("backlog");
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, check.id))).map((d) => [d.blockerTicketId, d.until])).toEqual([[build!.id, "merged"]]);
    // BOS-3890 widened it: any other ticket created waiting on an open ticket is work nobody started, so it waits in Backlog too.
    const plain = await c.create(c.dev.id, { title: "Plain follow-up after the build", noCode: false, waitsOn: build!.id });
    expect(plain.isError, plain.text).toBe(false);
    expect((await c.row(plain.id!)).systemState).toBe("backlog");
  });

  it("the one-time pass moves a Blocked check that only waits on a ticket to Backlog, leaves the others, and never moves one twice", async () => {
    const c = await setup();
    const seed = async (title: string, v: Partial<typeof tickets.$inferInsert>) => (await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title, systemState: "blocked", assigneeAgentId: c.dev.id, noCode: true, ...v }).returning())[0]!;
    const build = await seed("Unmerged build", { systemState: "in_progress", noCode: false });
    const wait = async (id: string) => c.db.insert(ticketDependencies).values({ blockedTicketId: id, blockerTicketId: build.id, until: "merged" });
    // The live shape: a "Watch for …" check, version 3, Blocked at creation with only its waits-on link.
    const check = await seed("Watch for BOS-3871 criterion 2: Over 3 days live", { checksTicketId: build.id, checksCriterion: 2, acceptanceCriteria: [LIVE.text] });
    await wait(check.id);
    const dated = await seed("Check with a date", { checksTicketId: build.id, checksCriterion: 3, blockedUntil: new Date(Date.now() + 2 * 86_400_000) });
    await wait(dated.id);
    const carded = await seed("Check with an open card", { checksTicketId: build.id, checksCriterion: 4 });
    await wait(carded.id);
    await c.db.insert(decisions).values({ companyId: c.co.company.id, kind: "question", question: "Did it show?", options: ["Yes", "No"], recommendedOption: "Yes", context: { type: "question", ticketId: carded.id } });
    const plain = await seed("A build Blocked on another build", {});
    await wait(plain.id);
    const merged = await seed("Check on a merged build", { checksTicketId: c.parent.id, checksCriterion: 2 });
    await wait(merged.id);
    const lines: string[] = [];
    expect(await parkWaitingChecks(c.db, { log: (l) => lines.push(l) })).toEqual([check.id]);
    expect(lines).toHaveLength(1);
    expect((await c.row(check.id)).systemState).toBe("backlog");
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, check.id))).length).toBe(1);
    for (const t of [dated, carded, plain, merged]) expect((await c.row(t.id)).systemState).toBe("blocked");
    // Once: put back in Blocked by hand, it stays there.
    await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, check.id));
    expect(await parkWaitingChecks(c.db)).toEqual([]);
    expect((await c.row(check.id)).systemState).toBe("blocked");
  });

  it("a second build folded into an open check adds a link only: Backlog stays Backlog and Watching stays Watching, never Blocked", async () => {
    const c = await setup();
    const A = { text: "On the next real server update, the update card closes by itself", after: "merge" as const };
    const B = { text: "After the next real update, the wrap-up note names the commit", after: "merge" as const };
    const a = await c.create(c.co.ceo.id, { title: "Update card closes", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, A] });
    // An existing check waiting in Backlog (e.g. from before BOS-4460 or created with waitsOn).
    const [check] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Watch for update card", systemState: "backlog", assigneeAgentId: c.dev.id, noCode: true, checksTicketId: a.id!, checksCriterion: 2, acceptanceCriteria: [A.text] }).returning();
    expect(check!.systemState).toBe("backlog");
    const b = await c.create(c.co.ceo.id, { title: "Wrap-up names the commit", noCode: false, assignee: "Other", acceptanceCriteria: [BEFORE, B] });
    await c.db.update(tickets).set({ mergeCommit: "b".repeat(40), mergedAt: new Date() }).where(eq(tickets.id, b.id!));
    const bOpened = await openLongWatchChecks(c.db, c.work, b.id!, { byAgentId: null, onMerge: true });
    expect(longWatchNote(bOpened)).toContain("Boss Man added it there");
    expect((await c.row(check!.id)).systemState).toBe("backlog");
    // A check already Watching (its first build is live) takes a third build's wait the same way.
    await c.db.update(tickets).set({ systemState: "watching" }).where(eq(tickets.id, check!.id));
    const d = await c.create(c.co.ceo.id, { title: "Banner shows the commit", noCode: false, assignee: "Other", acceptanceCriteria: [BEFORE, { text: "After the next real update, the banner shows the commit", after: "merge" as const }] });
    await c.db.update(tickets).set({ mergeCommit: "d".repeat(40), mergedAt: new Date() }).where(eq(tickets.id, d.id!));
    const dOpened = await openLongWatchChecks(c.db, c.work, d.id!, { byAgentId: null, onMerge: true });
    expect(longWatchNote(dOpened)).toContain("Boss Man added it there");
    expect((await c.row(check!.id)).systemState).toBe("watching");
  });

  it("a Backlog check is released when its build merges: Watching, with its assignee woken", async () => {
    const c = await setup();
    const [build] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Unmerged build", systemState: "in_progress", assigneeAgentId: c.other.id }).returning();
    const made = await c.create(c.dev.id, { checksCriterion: { ticket: c.parent.id, criterion: 2 }, waitsOn: build!.id });
    expect(made.isError, made.text).toBe(false);
    expect((await c.row(made.id!)).systemState).toBe("backlog");
    await c.db.update(tickets).set({ systemState: "done", mergeCommit: "c".repeat(40), mergedAt: new Date() }).where(eq(tickets.id, build!.id));
    await c.scheduler.releaseIfUnblocked(made.id!);
    expect((await c.row(made.id!)).systemState).toBe("watching");
  });
});

describe("BOS-4460: finishMerged opens long-watch check tickets on merge (not at creation)", () => {
  const WATCH = { text: "Over 3 days live, no main CI run is cancelled for a higher priority waiting request", after: "merge" as const };
  const ONCE = { text: "One go-live reading shows the new comment", after: "merge" as const };

  it("finishMerged opens a Watching check ticket on a normal merge with no carry, skips duplicates, and ignores null commits", async () => {
    const c = await setup();
    const ctx = reviewContext(c.db, { work: c.work } as unknown as ReviewDeps);
    const made = await c.create(c.co.ceo.id, { title: "Merge-time watch", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, WATCH, ONCE] });
    expect(made.isError, made.text).toBe(false);
    expect(await c.db.select().from(tickets).where(eq(tickets.checksTicketId, made.id!))).toEqual([]);

    // Null commit (no-code empty-diff path): opens nothing.
    const row0 = await c.row(made.id!);
    await ctx.finishMerged(row0, null);
    expect(await c.db.select().from(tickets).where(eq(tickets.checksTicketId, made.id!))).toEqual([]);

    // Real merge (with criterion 1 passed, no carried failures): opens one check ticket for criterion 2 only.
    await c.db.update(tickets).set({ stateNote: "1 pass" }).where(eq(tickets.id, made.id!));
    const row1 = await c.row(made.id!);
    await ctx.finishMerged(row1, "a".repeat(40), ["apps/server/src/app.ts"]);
    const checks = await c.db.select().from(tickets).where(eq(tickets.checksTicketId, made.id!));
    expect(checks).toHaveLength(1);
    expect([checks[0]!.checksCriterion, checks[0]!.assigneeAgentId, checks[0]!.systemState]).toEqual([2, c.dev.id, "watching"]);
    expect(checks[0]!.body).toMatch(/when [A-Z]+-\d+ merged/);
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, checks[0]!.id))).map((d) => [d.blockerTicketId, d.until])).toEqual([[made.id, "done"]]);

    // Re-running finishMerged when a check already exists (e.g. a legacy pre-BOS-4460 check) opens no duplicate.
    await ctx.finishMerged(await c.row(made.id!), "b".repeat(40), ["apps/server/src/app.ts"]);
    expect(await c.db.select().from(tickets).where(eq(tickets.checksTicketId, made.id!))).toHaveLength(1);
  });

  it("a build ticket cancelled before merge never opens a check ticket", async () => {
    const c = await setup();
    const made = await c.create(c.co.ceo.id, { title: "Cancelled before merge", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, WATCH] });
    expect(made.isError, made.text).toBe(false);
    expect(await c.db.select().from(tickets).where(eq(tickets.checksTicketId, made.id!))).toEqual([]);
    const cancelled = await c.setState(c.co.ceo.id, { ticketId: made.id!, state: "done", outcome: "cancelled", summary: "Superseded before build" });
    expect(cancelled.isError, cancelled.text).toBe(false);
    expect(await c.db.select().from(tickets).where(eq(tickets.checksTicketId, made.id!))).toEqual([]);
    expect(await openLongWatchChecks(c.db, c.work, made.id!, { byAgentId: null, onMerge: true })).toEqual([]);
  });

  it("an existing open check ticket for an unmerged build is left as it is, opens no duplicate at merge, and still writes its result back", async () => {
    const c = await setup();
    const ctx = reviewContext(c.db, { work: c.work } as unknown as ReviewDeps);
    const made = await c.create(c.co.ceo.id, { title: "Pre-existing check build", noCode: false, assignee: "Dev", acceptanceCriteria: [BEFORE, WATCH] });
    expect(made.isError, made.text).toBe(false);
    // Simulate an existing check ticket opened before BOS-4460 for an unmerged build.
    const [legacy] = await c.db
      .insert(tickets)
      .values({ companyId: c.co.company.id, projectId: c.project.id, title: "Watch for legacy criterion 2", systemState: "backlog", assigneeAgentId: c.dev.id, noCode: true, checksTicketId: made.id!, checksCriterion: 2, acceptanceCriteria: [WATCH.text] })
      .returning();
    // Editing unrelated fields on the unmerged build leaves the existing check open and untouched.
    const edited = await c.call(c.co.ceo.id, "update_ticket", { ticketId: made.id, body: "More context", reason: "tidy" });
    expect(edited.isError, edited.text).toBe(false);
    expect((await c.row(legacy!.id)).systemState).toBe("backlog");
    // Merging opens no duplicate check ticket.
    await c.db.update(tickets).set({ stateNote: "1 pass" }).where(eq(tickets.id, made.id!));
    await ctx.finishMerged(await c.row(made.id!), "c".repeat(40), ["apps/server/src/app.ts"]);
    const checks = await c.db.select().from(tickets).where(eq(tickets.checksTicketId, made.id!));
    expect(checks.map((x) => x.id)).toEqual([legacy!.id]);
    // Closing the existing check still writes its pass back on the build ticket's criterion 2.
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, legacy!.id));
    const reported = await c.setState(c.dev.id, { ticketId: legacy!.id, state: "done", summary: "1 pass: no main run cancelled in 3 days" });
    expect(reported.isError, reported.text).toBe(false);
    expect((await c.row(made.id!)).stateNote).toMatch(/reported: 2 pass/);
  });
});

describe("BOS-4565: a check ticket made before its build merges does not hold that build's merge", () => {
  // Only a build in a project with a code repo gets a merge commit, so the check -> build "until merged" path needs one.
  const setupWithRepo = async () => {
    const c = await setup();
    await c.db.update(projects).set({ repoUrl: "https://example.com/acme/customer-app.git" }).where(eq(projects.id, c.project.id));
    return c;
  };

  it("create_ticket checksCriterion on an unmerged build links check -> build, lets the build merge, and still blocks closing when untied", async () => {
    const c = await setupWithRepo();
    const ctx = reviewContext(c.db, { work: c.work } as unknown as ReviewDeps);
    const [build] = await c.db
      .insert(tickets)
      .values({ companyId: c.co.company.id, projectId: c.project.id, title: "Unmerged build with check", systemState: "review", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, LIVE], stateNote: "1 pass" })
      .returning();

    // Creating a check for an unmerged build does not add build -> check; instead check waits on build's merge.
    const made = await c.create(c.dev.id, { title: "Check before merge", checksCriterion: { ticket: build!.id, criterion: 2 } });
    expect(made.isError, made.text).toBe(false);
    expect(made.text).toContain("waits for that ticket to merge");
    expect((await c.row(made.id!)).systemState).toBe("backlog");
    expect(await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, build!.id))).toEqual([]);
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, made.id!))).map((d) => [d.blockerTicketId, d.until])).toEqual([[build!.id, "merged"]]);

    // Explicit waitsOn on the unmerged build is also accepted with no cycle refusal.
    const explicit = await c.create(c.dev.id, { title: "Check with explicit waitsOn", checksCriterion: { ticket: build!.id, criterion: 2 }, waitsOn: build!.id });
    expect(explicit.isError, explicit.text).toBe(false);
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, explicit.id!))).map((d) => [d.blockerTicketId, d.until])).toEqual([[build!.id, "merged"]]);

    // The merge gate has nothing holding the build while its check tickets are open.
    expect(await mergeWaits(c.db, build!)).toEqual([]);
    expect(await mergeHolds(c.db, build!.id)).toEqual([]);

    // Before merge, the build still cannot close (in a repo project the unmerged-code refusal comes first; the
    // unreported-criterion refusal is asserted after merge below).
    const preMergeClose = await c.setState(c.dev.id, { ticketId: build!.id, state: "done", summary: "1 pass" });
    expect(preMergeClose.isError).toBe(true);
    expect((await c.row(build!.id)).systemState).not.toBe("done");

    // The build merges cleanly with its checks open, and the check moves to Watching when released.
    await ctx.finishMerged(await c.row(build!.id), "d".repeat(40), ["apps/server/src/app.ts"]);
    await c.scheduler.releaseIfUnblocked(made.id!);
    expect((await c.row(made.id!)).systemState).toBe("watching");
    await c.db.update(tickets).set({ liveAt: new Date(), goLiveWait: null }).where(eq(tickets.id, build!.id));

    // Once both checks are untied (cancelled without a verdict), the merged build still cannot close without reporting criterion 2.
    for (const id of [made.id!, explicit.id!]) {
      const cancelled = await c.setState(c.co.ceo.id, { ticketId: id, state: "done", outcome: "cancelled", summary: "Dropped before running" });
      expect(cancelled.isError, cancelled.text).toBe(false);
    }
    // Closed by the CEO: in a repo project only a manager closes by hand, and even the CEO is refused here.
    const untiedClose = await c.setState(c.co.ceo.id, { ticketId: build!.id, state: "done", summary: "1 pass; live now" });
    expect(untiedClose.isError).toBe(true);
    expect(untiedClose.text).toContain(`Not reported: "${LIVE.text}"`);
  });

  it("sub-task check on an unmerged in_progress build (create_ticket or update_ticket parent) keeps the build in_progress and links check -> build", async () => {
    const c = await setupWithRepo();
    const [build] = await c.db
      .insert(tickets)
      .values({ companyId: c.co.company.id, projectId: c.project.id, title: "Active unmerged build", systemState: "in_progress", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, LIVE] })
      .returning();

    // Creating a check as a sub-task of its own unmerged in_progress build must NOT call waitOnSubtask or move build to blocked.
    const sub = await c.create(c.dev.id, { title: "Sub-task check before merge", parent: build!.id, checksCriterion: { ticket: build!.id, criterion: 2 } });
    expect(sub.isError, sub.text).toBe(false);
    expect(sub.text).toContain("waits for that ticket to merge");
    expect(sub.text).not.toContain("now waits on it until done");
    expect((await c.row(build!.id)).systemState).toBe("in_progress");
    expect((await c.row(sub.id!)).systemState).toBe("backlog");
    expect((await c.row(sub.id!)).parentTicketId).toBe(build!.id);
    expect(await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, build!.id))).toEqual([]);
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, sub.id!))).map((d) => [d.blockerTicketId, d.until])).toEqual([[build!.id, "merged"]]);

    // Reparenting an existing check ticket (even one with a legacy build -> check link) under its own unmerged build keeps build in_progress.
    const [legacyCheck] = await c.db
      .insert(tickets)
      .values({ companyId: c.co.company.id, projectId: c.project.id, title: "Legacy standalone check", systemState: "backlog", assigneeAgentId: c.dev.id, noCode: true, checksTicketId: build!.id, checksCriterion: 2, acceptanceCriteria: [LIVE.text] })
      .returning();
    await c.db.insert(ticketDependencies).values({ blockedTicketId: build!.id, blockerTicketId: legacyCheck!.id, until: "done" });
    const reparented = await c.call(c.co.ceo.id, "update_ticket", { ticketId: legacyCheck!.id, parentTicketId: build!.id, reason: "group under build" });
    expect(reparented.isError, reparented.text).toBe(false);
    expect((await c.row(build!.id)).systemState).toBe("in_progress");
    expect(await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, build!.id))).toEqual([]);
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, legacyCheck!.id))).map((d) => [d.blockerTicketId, d.until])).toEqual([[build!.id, "merged"]]);

    // Contrast: a sub-task check on an already-merged build still makes the merged build wait on it until done.
    const mergedSub = await c.create(c.dev.id, { title: "Sub-task check after merge", parent: c.parent.id, checksCriterion: { ticket: c.parent.id, criterion: 2 } });
    expect(mergedSub.isError, mergedSub.text).toBe(false);
    expect(mergedSub.text).toContain("now waits on it until done");
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, c.parent.id))).map((d) => [d.blockerTicketId, d.until])).toEqual([[mergedSub.id, "done"]]);
  });

  it("mergeWaits and mergeHolds ignore a legacy waits-on link to the ticket's own check, while keeping normal waits", async () => {
    const c = await setup();
    const [build] = await c.db
      .insert(tickets)
      .values({ companyId: c.co.company.id, projectId: c.project.id, title: "Build with legacy check link", systemState: "review", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, LIVE], stateNote: "1 pass" })
      .returning();
    const [other] = await c.db
      .insert(tickets)
      .values({ companyId: c.co.company.id, projectId: c.project.id, title: "Unrelated prerequisite", systemState: "in_progress", assigneeAgentId: c.other.id })
      .returning();
    const [ownCheck] = await c.db
      .insert(tickets)
      .values({ companyId: c.co.company.id, projectId: c.project.id, title: "Legacy own check", systemState: "backlog", assigneeAgentId: c.dev.id, noCode: true, checksTicketId: build!.id, checksCriterion: 2, acceptanceCriteria: [LIVE.text] })
      .returning();

    // Legacy build -> check (until: done) link (BOS-4548 shape); mergeWaits must ignore it.
    await c.db.insert(ticketDependencies).values({ blockedTicketId: build!.id, blockerTicketId: ownCheck!.id, until: "done" });
    expect(await mergeWaits(c.db, build!)).toEqual([]);
    expect(await mergeHolds(c.db, build!.id)).toEqual([]);

    // A normal waits-on link to another open ticket still holds the merge.
    await c.work.addDependency(build!.id, { ticketId: other!.id, until: "merged" }, c.dev.id);
    expect(await mergeWaits(c.db, build!)).toEqual([other!.id]);
    expect(await mergeHolds(c.db, build!.id)).toEqual([{ kind: "waits", ids: [other!.id] }]);
  });

  // Rex round 2: a noCode build, or one in a project with no repo, never gets a merge commit (its after-merge step closes
  // with none), so a check -> build "until merged" link would never clear. Those keep build -> check until done.
  it("a build that never gets a merge commit (noCode, or no repo) waits on its check until done; the check never waits on its merge", async () => {
    const c = await setupWithRepo();
    // Ticket links only (a refuseIfHeld system row has no blocker ticket).
    const linksOf = async (blocked: string) => (await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked))).filter((d) => d.blockerTicketId).map((d) => [d.blockerTicketId, d.until]);
    const insertBuild = async (projectId: string, title: string, noCode: boolean) =>
      (await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId, title, systemState: "in_progress", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, LIVE], noCode }).returning())[0]!;

    // noCode build in a project with a repo: create_ticket checksCriterion.
    const noCodeBuild = await insertBuild(c.project.id, "Research build, no code", true);
    const made = await c.create(c.dev.id, { title: "Check on a noCode build", checksCriterion: { ticket: noCodeBuild.id, criterion: 2 } });
    expect(made.isError, made.text).toBe(false);
    expect(made.text).toContain("now waits on it until done");
    expect(made.text).not.toContain("waits for that ticket to merge");
    expect(await linksOf(noCodeBuild.id)).toEqual([[made.id, "done"]]);
    expect(await linksOf(made.id!)).toEqual([]);
    // That link never holds a merge (mergeWaits skips the ticket's own check).
    expect(await mergeWaits(c.db, noCodeBuild)).toEqual([]);

    // Sub-task check of a noCode build: the sub-task wait stays, and no check -> build link is added.
    const sub = await c.create(c.dev.id, { title: "Sub-task check on a noCode build", parent: noCodeBuild.id, checksCriterion: { ticket: noCodeBuild.id, criterion: 2 } });
    expect(sub.isError, sub.text).toBe(false);
    expect(sub.text).toContain("now waits on it until done");
    expect((await linksOf(noCodeBuild.id)).map(([id]) => id)).toContain(sub.id);
    expect(await linksOf(sub.id!)).toEqual([]);
    // BOS-4632: and the build is not put in Blocked on its own check, which reports only once the build is finished.
    expect((await c.row(noCodeBuild.id)).systemState).toBe("in_progress");

    // Reparenting an existing check under a noCode build keeps the sub-task wait too.
    const [loose] = await c.db
      .insert(tickets)
      .values({ companyId: c.co.company.id, projectId: c.project.id, title: "Loose check of noCode build", systemState: "backlog", assigneeAgentId: c.dev.id, noCode: true, checksTicketId: noCodeBuild.id, checksCriterion: 2, acceptanceCriteria: [LIVE.text] })
      .returning();
    const moved = await c.call(c.co.ceo.id, "update_ticket", { ticketId: loose!.id, parentTicketId: noCodeBuild.id, reason: "group under build" });
    expect(moved.isError, moved.text).toBe(false);
    expect((await linksOf(noCodeBuild.id)).map(([id]) => id)).toContain(loose!.id);
    expect(await linksOf(loose!.id)).toEqual([]);

    // A code build in a project with no repo: same as noCode.
    const bare = await server.built.app.inject({ method: "POST", url: `/api/companies/${c.co.company.id}/projects`, headers: { cookie: server.cookie }, payload: { name: "Plans, no repo" } });
    const noRepoProject = bare.json() as { id: string };
    const noRepoBuild = await insertBuild(noRepoProject.id, "Build in a project with no repo", false);
    const madeNoRepo = await c.create(c.dev.id, { title: "Check on a no-repo build", project: "Plans, no repo", checksCriterion: { ticket: noRepoBuild.id, criterion: 2 } });
    expect(madeNoRepo.isError, madeNoRepo.text).toBe(false);
    expect(madeNoRepo.text).toContain("now waits on it until done");
    expect(await linksOf(noRepoBuild.id)).toEqual([[madeNoRepo.id, "done"]]);
    expect(await linksOf(madeNoRepo.id!)).toEqual([]);
  });

  // BOS-4632: the direction above is set when the check is made; a build that later turns noCode, or moves to a project
  // with no repo, has its open checks' links turned round, so the two never wait on each other for good.
  it("a build marked noCode, or moved to a project with no repo, after its check was made waits on the check instead", async () => {
    const c = await setupWithRepo();
    const linksOf = async (blocked: string) => (await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked))).filter((d) => d.blockerTicketId).map((d) => [d.blockerTicketId, d.until]);
    const insertBuild = async (title: string) =>
      (await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title, systemState: "backlog", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, LIVE] }).returning())[0]!;
    const [other] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Unrelated prerequisite", systemState: "in_progress", assigneeAgentId: c.other.id }).returning();

    // update_ticket noCode: the check's wait on the build's merge goes, the build waits on the check until done, and the
    // check's wait on another ticket is left alone.
    const viaTool = await insertBuild("Build later marked no code");
    const check = await c.create(c.dev.id, { title: "Check, tool", checksCriterion: { ticket: viaTool.id, criterion: 2 }, waitsOn: other!.id });
    expect(check.isError, check.text).toBe(false);
    expect(await linksOf(check.id!)).toEqual([[viaTool.id, "merged"], [other!.id, "merged"]]);
    await c.work.addDependency(viaTool.id, { ticketId: other!.id, until: "merged" }, c.dev.id);
    const marked = await c.call(c.co.ceo.id, "update_ticket", { ticketId: viaTool.id, noCode: true, reason: "turned out to be docs only" });
    expect(marked.isError, marked.text).toBe(false);
    expect(await linksOf(check.id!)).toEqual([[other!.id, "merged"]]);
    expect(await linksOf(viaTool.id)).toEqual([[other!.id, "merged"], [check.id, "done"]]);
    // Its own check holds no merge; its wait on the other ticket still does.
    expect(await mergeWaits(c.db, await c.row(viaTool.id))).toEqual([other!.id]);
    // The check waits only on the other ticket now, not on the build; once that is done it can start.
    expect((await openBlockers(c.db, check.id!)).map((b) => b.ticketId)).toEqual([other!.id]);
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, other!.id));
    expect(await openBlockers(c.db, check.id!)).toEqual([]);
    // The build still can't close before its check reports.
    const early = await c.setState(c.dev.id, { ticketId: viaTool.id, state: "done", summary: "1 pass" });
    expect(early.isError, early.text).toBe(true);
    expect(early.text).toContain(LIVE.text);
    expect((await c.row(viaTool.id)).systemState).not.toBe("done");
    // The check reports, and then the build closes.
    await c.db.update(tickets).set({ stateNote: "1 pass: the banner waited for the check" }).where(eq(tickets.id, check.id!));
    await c.work.updateTicket(check.id!, { state: "done", outcome: "completed", overLimit: true });
    expect((await c.row(viaTool.id)).stateNote).toMatch(/reported: 2 pass/);
    expect(await openBlockers(c.db, viaTool.id)).toEqual([]);
    const buildClosed = await c.setState(c.dev.id, { ticketId: viaTool.id, state: "done", summary: "1 pass; 2 pass (its check reported)" });
    expect(buildClosed.isError, buildClosed.text).toBe(false);
    expect((await c.row(viaTool.id)).systemState).toBe("done");

    // The owner's page (PATCH noCode) goes the same way. A closed check is left out.
    const viaPage = await insertBuild("Build marked no code on the page");
    const open = await c.create(c.dev.id, { title: "Check, page", checksCriterion: { ticket: viaPage.id, criterion: 2 } });
    const closed = await c.create(c.dev.id, { title: "Check, page, closed", checksCriterion: { ticket: viaPage.id, criterion: 2 } });
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, closed.id!));
    const patched = await server.built.app.inject({ method: "PATCH", url: `/api/tickets/${viaPage.id}`, headers: { cookie: server.cookie }, payload: { noCode: true } });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(await linksOf(open.id!)).toEqual([]);
    expect(await linksOf(viaPage.id)).toEqual([[open.id, "done"]]);
    expect(await linksOf(closed.id!)).toEqual([[viaPage.id, "merged"]]);

    // A move to a project with no repo, taking a sub-task check and a sub-task build (with its own check) along.
    const bare = await server.built.app.inject({ method: "POST", url: `/api/companies/${c.co.company.id}/projects`, headers: { cookie: server.cookie }, payload: { name: "Plans, no repo" } });
    const noRepoProject = bare.json() as { id: string };
    const moving = await insertBuild("Build moved to a project with no repo");
    const subCheck = await c.create(c.dev.id, { title: "Sub-task check", parent: moving.id, checksCriterion: { ticket: moving.id, criterion: 2 } });
    expect(await linksOf(subCheck.id!)).toEqual([[moving.id, "merged"]]);
    const kidBuild = (await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, parentTicketId: moving.id, title: "Sub-task build", systemState: "backlog", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, LIVE] }).returning())[0]!;
    const kidCheck = await c.create(c.dev.id, { title: "Check of the sub-task build", checksCriterion: { ticket: kidBuild.id, criterion: 2 } });
    expect(await linksOf(kidCheck.id!)).toEqual([[kidBuild.id, "merged"]]);
    const movedOut = await c.call(c.co.ceo.id, "update_ticket", { ticketId: moving.id, project: "Plans, no repo", reason: "planning only" });
    expect(movedOut.isError, movedOut.text).toBe(false);
    expect((await c.row(moving.id)).projectId).toBe(noRepoProject.id);
    expect(await linksOf(subCheck.id!)).toEqual([]);
    expect(await linksOf(moving.id)).toEqual([[subCheck.id, "done"]]);
    expect(await linksOf(kidCheck.id!)).toEqual([]);
    expect(await linksOf(kidBuild.id)).toEqual([[kidCheck.id, "done"]]);

    // A move between two repo projects changes nothing.
    const stays = await insertBuild("Build moved between repo projects");
    const staysCheck = await c.create(c.dev.id, { title: "Check that stays", checksCriterion: { ticket: stays.id, criterion: 2 } });
    const repo2 = (await server.built.app.inject({ method: "POST", url: `/api/companies/${c.co.company.id}/projects`, headers: { cookie: server.cookie }, payload: { name: "Second app" } })).json() as { id: string };
    await c.db.update(projects).set({ repoUrl: "https://example.com/acme/second-app.git" }).where(eq(projects.id, repo2.id));
    expect((await c.call(c.co.ceo.id, "update_ticket", { ticketId: stays.id, project: "Second app", reason: "other repo" })).isError).toBe(false);
    expect(await linksOf(staysCheck.id!)).toEqual([[stays.id, "merged"]]);
    expect(await linksOf(stays.id)).toEqual([]);
  });

  // Rod round 1: the build -> check link must not stop an unstarted build's own developer starting it (the check can
  // only report on the finished build), nor keep it in Blocked once everything else it waits on has finished.
  it("an unstarted build turned noCode can still be started by its own developer, and leaves Blocked when its other waits finish", async () => {
    const c = await setupWithRepo();
    const linksOf = async (blocked: string) => (await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked))).filter((d) => d.blockerTicketId).map((d) => [d.blockerTicketId, d.until]);
    const insertBuild = async (title: string, systemState: "ready" | "blocked") =>
      (await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title, systemState, assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, LIVE] }).returning())[0]!;

    // set_ticket_state in_progress by the build's own developer.
    const ready = await insertBuild("Ready build later marked no code", "ready");
    const check = await c.create(c.dev.id, { title: "Check, unstarted", checksCriterion: { ticket: ready.id, criterion: 2 } });
    expect((await c.call(c.co.ceo.id, "update_ticket", { ticketId: ready.id, noCode: true, reason: "docs only" })).isError).toBe(false);
    expect(await linksOf(ready.id)).toEqual([[check.id, "done"]]);
    const started = await c.setState(c.dev.id, { ticketId: ready.id, state: "in_progress" });
    expect(started.isError, started.text).toBe(false);
    expect((await c.row(ready.id)).systemState).toBe("in_progress");
    // Rod round 2: nor can it be parked in Blocked on that check alone, where neither would ever move.
    const parked = await c.setState(c.dev.id, { ticketId: ready.id, state: "blocked", summary: "Waiting for the live check" });
    expect(parked.isError, parked.text).toBe(true);
    expect(parked.text).toContain("its own after-merge check doesn't count");
    expect((await c.row(ready.id)).systemState).toBe("in_progress");

    // The same start through work.updateTicket (the page and every service move) by the developer.
    const ready2 = await insertBuild("Second ready build later marked no code", "ready");
    await c.create(c.dev.id, { title: "Check, unstarted, second", checksCriterion: { ticket: ready2.id, criterion: 2 } });
    await c.work.updateTicket(ready2.id, { noCode: true, byAgentId: c.co.ceo.id });
    await c.work.updateTicket(ready2.id, { state: "in_progress", byAgentId: c.dev.id });
    expect((await c.row(ready2.id)).systemState).toBe("in_progress");

    // Any other open wait still stops the start, and is the only one named.
    const ready3 = await insertBuild("Third ready build later marked no code", "ready");
    await c.create(c.dev.id, { title: "Check, unstarted, third", checksCriterion: { ticket: ready3.id, criterion: 2 } });
    const [other] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Unrelated prerequisite", systemState: "in_progress", assigneeAgentId: c.other.id }).returning();
    await c.work.addDependency(ready3.id, { ticketId: other!.id, until: "done", untilReason: "needs it finished" }, c.dev.id);
    await c.work.updateTicket(ready3.id, { noCode: true, byAgentId: c.co.ceo.id });
    const refused = await c.setState(c.dev.id, { ticketId: ready3.id, state: "in_progress" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('"Unrelated prerequisite"');
    expect(refused.text).not.toContain("Check, unstarted, third");

    // In Blocked on that other ticket and its own check: once the other ticket is done it goes to Ready.
    await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, ready3.id));
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, other!.id));
    expect(await c.scheduler.releaseIfUnblocked(ready3.id)).toBe(true);
    expect((await c.row(ready3.id)).systemState).toBe("ready");
  });

  // Rod round 1: removing a project's repo (the owner's project settings) loses the merge commit the same way.
  it("removing a project's repo turns its unmerged builds' check links round", async () => {
    const c = await setupWithRepo();
    const linksOf = async (blocked: string) => (await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked))).filter((d) => d.blockerTicketId).map((d) => [d.blockerTicketId, d.until]);
    const [build] = await c.db.insert(tickets).values({ companyId: c.co.company.id, projectId: c.project.id, title: "Build whose project loses its repo", systemState: "in_progress", assigneeAgentId: c.dev.id, acceptanceCriteria: [BEFORE, LIVE] }).returning();
    const check = await c.create(c.dev.id, { title: "Check, repo removed", checksCriterion: { ticket: build!.id, criterion: 2 } });
    expect(await linksOf(check.id!)).toEqual([[build!.id, "merged"]]);
    // Another change to the project leaves it alone.
    const renamed = await server.built.app.inject({ method: "PATCH", url: `/api/projects/${c.project.id}`, headers: { cookie: server.cookie }, payload: { starred: true } });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(await linksOf(check.id!)).toEqual([[build!.id, "merged"]]);
    const cleared = await server.built.app.inject({ method: "PATCH", url: `/api/projects/${c.project.id}`, headers: { cookie: server.cookie }, payload: { repoUrl: null } });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(await linksOf(check.id!)).toEqual([]);
    expect(await linksOf(build!.id)).toEqual([[check.id, "done"]]);
  });
});
