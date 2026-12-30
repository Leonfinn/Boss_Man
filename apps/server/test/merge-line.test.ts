// BOS-769: the merge line's timeline. Each approved ticket's pass through the line (approved, every merge check
// queued/started/ended, each hold with its reason, merged or left) is written as activity rows of kind
// "merge_line", so a jam's length can be measured afterwards. These tests drive real landings against a fake runner.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";

vi.hoisted(() => { process.env.BOSSMAN_CHECK_JOB_POLL_MS = "20"; });
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { activity, checkJobs, tickets } from "../src/db/schema.js";
import { clashWords, leftLineSince, lineEvent, MERGE_LINE_KIND, newestSeatHold, recordCancelled, type MergeLineEvent } from "../src/services/merge-line.js";
import { buildBrief } from "../src/services/brief.js";
import { approveAndWait } from "./helpers.js";
import { CHECK_JOBS, playQueue, QUEUE_PREPARED, type CheckAnswer } from "./helpers/queue-runner.js";

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let app: ReturnType<typeof buildApp> | undefined;
let stopQueue: (() => void) | undefined;
beforeAll(async () => {
  shared = await sharedDatabase();
});
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
});
afterAll(async () => {
  stopQueue?.();
  await (await app)?.app.close();
  await shared.close();
});

const DIFF: WorkspaceDiff = {
  baseCommit: "a".repeat(40),
  head: "b".repeat(40),
  commits: [{ sha: "b".repeat(40), subject: "Add rate limiting" }],
  files: [{ path: "src/limit.ts", added: 1, removed: 0 }],
  diff: "diff --git a/src/limit.ts b/src/limit.ts",
  truncated: false,
};
const PASS = { ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 5 };
const FAIL = { ok: false, exitCode: 1, timedOut: false, output: "FAIL src/limit.test.ts: expected 1 got 2", ms: 5 };

// handQueue: the test moves the check job's rows itself, so the runner takes no check jobs and nothing pumps the queue.
type Answers = { verify?: unknown; merge?: unknown; carried?: unknown; handQueue?: boolean };

async function setup(answers: Answers = {}) {
  // BOS-1503: every merge with checks is a queued job, so the runner answers a prepare with the tree to check, plays the
  // queue's check.run with the verify answer, and pushes on finish.
  const a: Answers = { verify: PASS, merge: (x: { phase?: string }) => (x.phase === "prepare" ? QUEUE_PREPARED : { status: "merged", commit: QUEUE_PREPARED.commit }), carried: { carried: [] }, ...answers };
  stopQueue?.();
  await shared.reset();
  const { db } = shared;
  const built = await (app ??= buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" }));
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git", verifyCommand: "pnpm test" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  const queue = playQueue(built.checks, reg.runnerId, () => a.verify as CheckAnswer);
  stopQueue = queue.stop;
  if (a.handQueue) queue.stop();
  built.runners.connect(reg.runnerId, (c) => {
    sent.push(c);
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") reply(DIFF);
    if (c.type === "check.run") queue.run(c);
    if (c.type === "workspace.merge") reply(typeof a.merge === "function" ? (a.merge as (c: unknown) => unknown)(c) : a.merge);
    if (c.type === "workspace.carried") reply(a.carried);
    if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
    return true;
  }, a.handQueue ? ["carried-check"] : ["carried-check", CHECK_JOBS]);
  const newTicket = async (title: string) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    return t;
  };
  const ticket = await newTicket("Add rate limiting");
  const line = async (ticketId = ticket.id) =>
    (await db.select({ at: activity.at, detail: activity.detail, summary: activity.summary, agentId: activity.agentId }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND))).orderBy(asc(activity.at))).map((r) => ({ ...r, detail: r.detail as unknown as MergeLineEvent }));
  return { ...built, db, req, company, worker, project, ticket, newTicket, sent, answers: a, line };
}

const events = (rows: Array<{ detail: MergeLineEvent }>) => rows.map((r) => r.detail.event);

describe("the merge line's timeline (BOS-769)", () => {
  it("records approved, the check's queue, start and end, and the merge, in time order", async () => {
    const c = await setup();
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    const rows = await c.line();
    expect(events(rows)).toEqual(["approved", "attempt", "check_queued", "check_started", "check_ended", "merged"]);
    expect(rows[0]!.detail).toMatchObject({ event: "approved", by: "the owner" });
    expect(rows.find((r) => r.detail.event === "check_ended")!.detail).toMatchObject({ check: "pnpm test", way: "queue", passed: true });
    expect(rows.at(-1)!.detail).toMatchObject({ event: "merged", commit: "c".repeat(40) });
    for (let i = 1; i < rows.length; i++) expect(rows[i]!.at.getTime()).toBeGreaterThanOrEqual(rows[i - 1]!.at.getTime());
    // No agent on the rows, so "what did this run do" readers never count them as an agent's work.
    expect(rows.every((r) => r.agentId === null)).toBe(true);
  });

  it("records a failed check as passed: false, then the ticket leaving the line", async () => {
    const c = await setup({ verify: FAIL });
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
    const rows = await c.line();
    expect(events(rows)).toEqual(["approved", "attempt", "check_queued", "check_started", "check_ended", "left", "attempt_failed"]);
    expect(rows[4]!.detail).toMatchObject({ passed: false });
    expect(rows[5]!.detail).toMatchObject({ event: "left", to: "in_progress" });
    expect(rows[6]!.detail).toMatchObject({ event: "attempt_failed", reason: "check_failed" });
  });

  it("records a carried-work hold with the tickets it waits on, once, and ends it when the merge goes ahead", async () => {
    const c = await setup();
    const other = await c.newTicket("Permission gate");
    c.answers.carried = { carried: [{ ticketId: other.id, branch: `bossman/${other.id}` }] };
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "carried" });
    // A retry that is held for the same reason does not open a second hold.
    expect(await c.review.land(c.ticket.id, "Boss Man (retry)")).toMatchObject({ outcome: "carried" });
    let rows = await c.line();
    expect(events(rows)).toEqual(["approved", "attempt", "hold_started", "attempt"]);
    expect(rows[2]!.detail).toMatchObject({ event: "hold_started", hold: "carried", carried: [{ ticketId: other.id, title: "Permission gate" }] });
    // The other ticket merges, so the next attempt goes through: the hold ends when its check is queued.
    c.answers.carried = { carried: [] };
    expect(await c.review.land(c.ticket.id, "Boss Man (the ticket it waited for has merged)")).toMatchObject({ outcome: "merged" });
    rows = await c.line();
    expect(events(rows)).toEqual(["approved", "attempt", "hold_started", "attempt", "attempt", "hold_ended", "check_queued", "check_started", "check_ended", "merged"]);
    expect(rows[5]!.detail).toMatchObject({ hold: "carried", since: rows[2]!.at.toISOString() });
  });

  it("closes an open hold before the next event, with how long it lasted", async () => {
    const c = await setup();
    const t = { id: c.ticket.id, companyId: c.company.id };
    await lineEvent(c.db, t, { event: "approved", by: "Geoffrey" }, new Date("2026-11-07T08:00:00Z"));
    await lineEvent(c.db, t, { event: "hold_started", hold: "carried", carried: [{ ticketId: "x", title: "X" }] }, new Date("2026-11-07T08:01:00Z"));
    // The same hold again is not a new hold.
    await lineEvent(c.db, t, { event: "hold_started", hold: "carried", carried: [{ ticketId: "x", title: "X" }] }, new Date("2026-11-07T09:00:00Z"));
    // A retry in between that is held again doesn't end it: one jam is one hold.
    await lineEvent(c.db, t, { event: "attempt", by: "Boss Man" }, new Date("2026-11-07T12:00:00Z"));
    await lineEvent(c.db, t, { event: "check_queued", check: "pnpm test", way: "gate" }, new Date("2026-11-07T17:01:00Z"));
    const rows = await c.line();
    expect(events(rows)).toEqual(["approved", "hold_started", "attempt", "hold_ended", "check_queued"]);
    expect(rows[3]!.detail).toMatchObject({ event: "hold_ended", hold: "carried", since: "2026-11-07T08:01:00.000Z", heldMs: 9 * 3_600_000 });
    expect(rows[3]!.at.toISOString()).toBe("2026-11-07T17:01:00.000Z");
    expect(rows[4]!.at.getTime()).toBeGreaterThan(rows[3]!.at.getTime());
  });

  it("ends a hold when the ticket is sent back, and writes nothing for a ticket that was never approved", async () => {
    const c = await setup();
    const other = await c.newTicket("Permission gate");
    c.answers.carried = { carried: [{ ticketId: other.id, branch: `bossman/${other.id}` }] };
    await approveAndWait(c.req, c.ticket.id);
    await c.req("PATCH", `/api/tickets/${c.ticket.id}`, { state: "in_progress" });
    expect(events(await c.line())).toEqual(["approved", "attempt", "hold_started", "hold_ended", "left"]);
    // "Permission gate" was in review but never approved: moving it out leaves no row.
    await c.req("PATCH", `/api/tickets/${other.id}`, { state: "in_progress" });
    expect(await c.line(other.id)).toEqual([]);
  });

  it("takes a queued check's wait, start and end from its job in the server check queue", async () => {
    const prepared = { status: "prepared", commit: "f".repeat(40), tree: "9".repeat(40), targetSha: "1".repeat(40), branchSha: "b".repeat(40) };
    const c = await setup({ handQueue: true, merge: (x: { phase?: string }) => (x.phase === "prepare" ? prepared : { status: "merged", commit: prepared.commit }) });
    const res = approveAndWait(c.req, c.ticket.id);
    let job: typeof checkJobs.$inferSelect | undefined;
    for (let i = 0; i < 100 && !job; i++) {
      [job] = await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id));
      if (!job) await new Promise((r) => setTimeout(r, 20));
    }
    // Plays the dispatcher; the poll notices each change a little later, but the rows carry the job's own times.
    const startedAt = new Date();
    await c.db.update(checkJobs).set({ state: "running", startedAt }).where(eq(checkJobs.id, job!.id));
    await new Promise((r) => setTimeout(r, 100));
    const endedAt = new Date();
    await c.db.update(checkJobs).set({ state: "passed", exitCode: 0, endedAt }).where(eq(checkJobs.id, job!.id));
    expect((await res).json()).toMatchObject({ outcome: "merged" });
    const rows = await c.line();
    expect(events(rows)).toEqual(["approved", "attempt", "check_queued", "check_started", "check_ended", "merged"]);
    expect(rows[3]!.detail).toMatchObject({ way: "queue", jobId: job!.id });
    expect(rows[3]!.at.toISOString()).toBe(startedAt.toISOString());
    expect(rows[4]!.detail).toMatchObject({ passed: true });
    expect(rows[4]!.at.toISOString()).toBe(endedAt.toISOString());
  });

  // Nothing in the server deletes activity or check_jobs rows (no retention job); this guards against one
  // being added that would cut Moony's history short. A full pass through the line runs in between.
  it("keeps records and merge-check results older than 30 days readable", async () => {
    const c = await setup();
    const old = await c.newTicket("Old work");
    const day = 24 * 60 * 60 * 1000;
    const at = (days: number) => new Date(Date.now() - days * day);
    await lineEvent(c.db, { id: old.id, companyId: c.company.id }, { event: "check_ended", check: "pnpm test", way: "gate", passed: true }, at(41));
    await lineEvent(c.db, { id: old.id, companyId: c.company.id }, { event: "merged", commit: "d".repeat(40) }, at(40));
    const [job] = await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: c.project.id, ticketId: old.id, kind: "merge", scope: "full", commit: "e".repeat(40), tree: "8".repeat(40), state: "passed", exitCode: 0, queuedAt: at(41), startedAt: at(41), endedAt: at(40) }).returning();
    await approveAndWait(c.req, c.ticket.id);
    expect(events(await c.line(old.id))).toEqual(["check_ended", "merged"]);
    expect((await c.line(old.id))[0]!.detail).toMatchObject({ passed: true });
    expect(await c.db.select().from(checkJobs).where(eq(checkJobs.id, job!.id))).toHaveLength(1);
  });

  it("keeps the rows out of the agents' brief", async () => {
    const c = await setup();
    await approveAndWait(c.req, c.ticket.id);
    expect((await c.line()).length).toBeGreaterThan(0);
    const brief = await buildBrief(c.db, { companyId: c.company.id, agentId: c.worker.id, role: "worker", since: null, now: new Date() });
    expect(brief).not.toContain("Merge queue:");
  });

  // The worker brief above only lists open tickets, so it would pass even with no filter. The CEO brief lists every
  // company change, so this one fails if the merge_line filter in the brief is removed (checked in a scratch copy).
  it("keeps the rows out of the CEO's 'Changes since the last brief' list, while ordinary changes still show", async () => {
    const c = await setup();
    await approveAndWait(c.req, c.ticket.id);
    expect((await c.line()).length).toBeGreaterThan(0);
    await lineEvent(c.db, { id: c.ticket.id, companyId: c.company.id }, { event: "left", to: "in_progress" }, new Date());
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: c.ticket.id, kind: "state", summary: "Moved to in_progress by the owner", at: new Date() });
    const brief = await buildBrief(c.db, { companyId: c.company.id, agentId: c.worker.id, role: "ceo", since: null, now: new Date() });
    expect(brief).toContain("Moved to in_progress by the owner");
    expect(brief).not.toContain("Merge queue:");
  });
});

// BOS-3542: stopping a merge attempt is a "left" row (to: cancelled) that every landing loop already reads, so it holds after a restart.
describe("recordCancelled (BOS-3542)", () => {
  const sayWho = "the owner (Leon)";
  it("writes a left row naming who stopped it, which leftLineSince sees for an attempt begun before it and not for one begun after", async () => {
    const c = await setup({ handQueue: true });
    const t = { id: c.ticket.id, companyId: c.company.id };
    await lineEvent(c.db, t, { event: "attempt", by: "the owner" });
    const begun = new Date(Date.now() - 1_000);
    await recordCancelled(c.db, t, sayWho);
    const rows = await c.line();
    expect(rows.map((r) => r.detail.event)).toEqual(["attempt", "left"]);
    expect(rows[1]!.detail).toMatchObject({ event: "left", to: "cancelled", by: sayWho });
    expect(rows[1]!.summary).toBe(`Merge queue: the merge attempt was stopped by ${sayWho}; it gave up its place in the merge queue`);
    expect(await leftLineSince(c.db, t.id, begun)).toBe(true);
    // A fresh attempt begun after the stop is not ended by it.
    const later = new Date(begun.getTime() + 60 * 60_000);
    expect(await leftLineSince(c.db, t.id, later)).toBe(false);
  });

  it("still writes the row when the line's last row says the ticket is not in it (an adopted merge writes no attempt row), so the stop is never dropped", async () => {
    const c = await setup({ handQueue: true });
    const t = { id: c.ticket.id, companyId: c.company.id };
    // lineEvent alone drops a "left" for a ticket the line has no open row for: a row that would stop nothing.
    await lineEvent(c.db, t, { event: "left", to: "in_progress" });
    expect(await c.line()).toEqual([]);
    const begun = new Date(Date.now() - 1_000);
    await recordCancelled(c.db, t, sayWho);
    expect(await leftLineSince(c.db, t.id, begun)).toBe(true);
    expect((await c.line()).map((r) => r.detail)).toEqual([{ event: "left", to: "cancelled", by: sayWho }]);
  });
});

// BOS-4217: a seat hold now carries why it is happening, so newestSeatHold reads it back for the Merge queue page and the
// reading; a wait that changes cause (slots full → update hold → restart) is a new hold row, not the same one kept open.
describe("seat wait reasons on the merge line (BOS-4217)", () => {
  it("records the reason on the hold and reads it back while it is the newest row", async () => {
    const c = await setup({ handQueue: true });
    const t = { id: c.ticket.id, companyId: c.company.id };
    const at0 = new Date(Date.now() + 1_000);
    const at1 = new Date(at0.getTime() + 5 * 60_000);
    const at2 = new Date(at1.getTime() + 5 * 60_000);
    await lineEvent(c.db, t, { event: "attempt", by: "Boss Man" }, new Date(at0.getTime() - 1_000));
    await lineEvent(c.db, t, { event: "hold_started", hold: "train", why: "slots_full", note: "waiting for a place in the merge queue" }, at0);
    expect(await newestSeatHold(c.db, t.id)).toMatchObject({ reason: "slots_full", detail: null });
    const rows = await c.line();
    expect(rows.at(-1)!.detail).toMatchObject({ event: "hold_started", hold: "train", why: "slots_full" });
    // An update hold is a different hold: the first one ends and a new row carries the new reason.
    await lineEvent(c.db, t, { event: "hold_started", hold: "train", why: "update_hold", note: "waiting for a place in the merge queue" }, at1);
    const after = await c.line();
    expect(after.map((r) => r.detail.event)).toEqual(["attempt", "hold_started", "hold_ended", "hold_started"]);
    expect(after.at(-1)!.detail).toMatchObject({ event: "hold_started", why: "update_hold" });
    expect(await newestSeatHold(c.db, t.id)).toMatchObject({ reason: "update_hold" });
    // Once it is seated (a check starts), the newest row is not a seat hold any more.
    await lineEvent(c.db, t, { event: "check_queued", check: "pnpm test", way: "gate" }, at2);
    expect(await newestSeatHold(c.db, t.id)).toBeNull();
  });

  it("keeps an 'other' reason's own words so the page can show them", async () => {
    const c = await setup({ handQueue: true });
    const t = { id: c.ticket.id, companyId: c.company.id };
    await lineEvent(c.db, t, { event: "attempt", by: "Boss Man" }, new Date(Date.now() - 1_000));
    await lineEvent(c.db, t, { event: "hold_started", hold: "train", why: "other", whyText: "the fix for a broken main is landing first" }, new Date());
    expect(await newestSeatHold(c.db, t.id)).toMatchObject({ reason: "other", detail: "the fix for a broken main is landing first" });
  });

  it("records the interruption reason for a merge the restart cap holds, and ends it when its attempt starts", async () => {
    const c = await setup({ handQueue: true });
    const t = { id: c.ticket.id, companyId: c.company.id };
    const at0 = new Date(Date.now() + 1_000);
    const at1 = new Date(at0.getTime() + 5 * 60_000);
    await lineEvent(c.db, t, { event: "attempt", by: "Boss Man" }, new Date(at0.getTime() - 1_000));
    await lineEvent(c.db, t, { event: "hold_started", hold: "train", why: "interrupted", note: "waiting to restart after the server restart, a few restarts at a time" }, at0);
    expect(await newestSeatHold(c.db, t.id)).toMatchObject({ reason: "interrupted" });
    // A repeat of the same hold while the cap still holds it is not written again.
    await lineEvent(c.db, t, { event: "hold_started", hold: "train", why: "interrupted", note: "waiting to restart after the server restart, a few restarts at a time" }, new Date(at0.getTime() + 60_000));
    expect((await c.line()).filter((r) => (r.detail as { event?: string }).event === "hold_started")).toHaveLength(1);
    // Starting again (the attempt row) means the newest row is no longer the hold, and the check starting ends the hold; a
    // later wait is not read as an interruption either.
    await lineEvent(c.db, t, { event: "attempt", by: "Boss Man" }, at1);
    expect(await newestSeatHold(c.db, t.id)).toBeNull();
    await lineEvent(c.db, t, { event: "check_queued", check: "pnpm test", way: "gate" }, new Date(at1.getTime() + 1_000));
    expect(await newestSeatHold(c.db, t.id)).toBeNull();
    const events = (await c.line()).map((r) => (r.detail as { event: string }).event);
    expect(events).toEqual(["attempt", "hold_started", "attempt", "hold_ended", "check_queued"]);
  });
});

describe("clashWords", () => {
  it("says who clashed and nothing about files when there is no clash", () => {
    expect(clashWords([], [])).toBe("the tickets ahead");
    expect(clashWords([], [], 0)).toBe("the tickets ahead");
  });

  it("counts one file in the singular, naming the file", () => {
    expect(clashWords(["BOS-1471"], ["src/limit.ts"])).toBe("BOS-1471 in 1 file (src/limit.ts)");
  });

  it("names several clashing tickets and files, counting and listing them", () => {
    expect(clashWords(["BOS-1", "BOS-2"], ["a.ts", "b.ts"])).toBe("BOS-1, BOS-2 in 2 files (a.ts, b.ts)");
  });

  it("falls back to 'the tickets ahead' when no ticket is named, still counting the files", () => {
    expect(clashWords([], ["a.ts", "b.ts", "c.ts"])).toBe("the tickets ahead in 3 files (a.ts, b.ts, c.ts)");
  });

  it("shows at most three files and marks the rest with an ellipsis", () => {
    expect(clashWords(["main"], ["a.ts", "b.ts", "c.ts", "d.ts"])).toBe("main in 4 files (a.ts, b.ts, c.ts, …)");
  });

  it("uses the explicit total when only some files were kept, and counts even with none kept", () => {
    expect(clashWords(["main"], ["a.ts", "b.ts"], 30)).toBe("main in 30 files (a.ts, b.ts, …)");
    expect(clashWords(["main"], [], 7)).toBe("main in 7 files");
  });
});
