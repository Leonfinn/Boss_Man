import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, checkResults, decisions, notifications, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { CARRY_ON_NOTE } from "../src/services/check-wording.js";
import { closeHold, ensureSystemHold, openHold } from "../src/services/review-holds.js";
import { HELD_AGENT } from "../src/services/fair-share.js";
import { PREFLIGHT_KIND, PREFLIGHT_STARTED_KIND } from "../src/services/ci-preflight.js";
import { MERGE_LINE_KIND } from "../src/services/merge-line.js";
import { CEO_EVERY_MS, CI_RUN_SLOW_MS, judge, OWNER_AFTER_MS, PRIORITY_WATCH_REASON, priorityWatchService, QUIET_AFTER_MS, stopped, type Facts } from "../src/services/priority-watch.js";
import { STARTED_ON_WAKE, systemMoveTicket } from "../src/services/ticket-transition.js";
import { WAKE_CLASS } from "../src/services/wake-classes.js";

const NOW = new Date("2026-11-14T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MIN = 60_000;

const facts = (over: Partial<Facts> = {}): Facts => ({
  state: "in_progress",
  lastActiveAt: ago(10 * MIN),
  liveRuns: [],
  queuedWakes: 0,
  deferredWakes: [],
  checkJobs: [],
  pendingReviews: 0,
  openCards: 0,
  openWaitsOn: 0,
  bookedUntil: null,
  line: null,
  seatsFree: false,
  taken: null,
  capacity: null,
  lastRun: null,
  movedBack: null,
  left: null,
  ...over,
});
const causes = (f: Facts) => judge(f, NOW).alarms.map((a) => a.cause);

describe("priority watch: what counts as a next step", () => {
  it("alarms when nothing is under way and the ticket has been quiet", () => {
    const v = judge(facts({ deferredWakes: ["company at its run limit"] }), NOW);
    expect(v.alarms.map((a) => a.cause)).toEqual(["nothing"]);
    expect(v.alarms[0]!.text).toContain("company at its run limit");
  });

  it("does not alarm for a ticket that went quiet only just now", () => {
    expect(causes(facts({ lastActiveAt: ago(QUIET_AFTER_MS - MIN) }))).toEqual([]);
  });

  it.each([
    ["a live run", { liveRuns: [{ agent: "Zippy", startedAt: ago(MIN) }] }],
    ["a queued wake", { queuedWakes: 1 }],
    ["a queued check", { checkJobs: [{ kind: "pre_review", state: "queued", reason: null }] }],
    ["a running check", { checkJobs: [{ kind: "merge", state: "running", reason: null }] }],
    ["a review with a reviewer", { state: "review", pendingReviews: 1 }],
    ["a merge check on the line", { state: "review", line: { event: "check_started", at: ago(20 * MIN) } }],
    ["an open owner card", { openCards: 1 }],
    ["a blocker still open", { state: "blocked", openWaitsOn: 1 }],
    ["a booked check ahead", { bookedUntil: new Date(NOW.getTime() + 10 * MIN) }],
  ] as Array<[string, Partial<Facts>]>)("%s is a next step", (_n, over) => {
    expect(causes(facts(over))).toEqual([]);
  });

  it("a booked check in the past is not a next step", () => {
    expect(causes(facts({ bookedUntil: ago(MIN) }))).toEqual(["nothing"]);
  });

  it("a cut-off run alarms, quoting the run's outcome", () => {
    const check = [{ kind: "pre_review", state: "running", reason: null }];
    const v = judge(facts({ checkJobs: check, lastRun: { id: "r1", outcome: "lost: runner went away", endedAt: ago(2 * MIN) } }), NOW);
    expect(v.alarms.map((a) => a.cause)).toEqual(["cut_off"]);
    expect(v.alarms[0]!.text).toContain("lost: runner went away");
    // A normal end is not a cut-off.
    expect(causes(facts({ checkJobs: check, lastRun: { id: "r2", outcome: "end_turn", endedAt: ago(2 * MIN) } }))).toEqual([]);
  });

  it("BOS-4404: a cut-off run whose retry wake is already queued or held is not news (17 Dec: 64 look-only CEO runs)", () => {
    const lastRun = { id: "r1", outcome: "lost: never started", endedAt: ago(2 * MIN) };
    expect(causes(facts({ queuedWakes: 1, lastRun }))).toEqual([]);
    expect(causes(facts({ deferredWakes: ["company at its run limit"], lastRun, lastActiveAt: ago(MIN) }))).toEqual([]);
  });

  it("a move backwards and a 'left' event alarm even while something is under way", () => {
    expect(causes(facts({ queuedWakes: 1, movedBack: { id: "a1", text: "review -> in_progress" } }))).toEqual(["moved_back"]);
    expect(causes(facts({ state: "in_progress", queuedWakes: 1, left: { id: "a2", to: "in_progress" } }))).toEqual(["left_line"]);
  });

  it("with no train facts, a place free while the ticket waits falls back to the older words", () => {
    // BOS-3879: this server has no train for the project (taken/capacity null), so the check-slot reading and older words stand.
    const line = { event: "hold_started", hold: "train", at: ago(8 * MIN) };
    expect(causes(facts({ state: "review", line, seatsFree: true }))).toEqual(["seat_free"]);
    // BOS-3642 / BOS-4217: the alarm's own words say "a place in the merge queue", never "merge-train seat".
    const [alarm] = judge(facts({ state: "review", line, seatsFree: true }), NOW).alarms;
    expect(alarm!.text).toMatch(/for a place in the merge queue while a check slot is free$/);
    expect(causes(facts({ state: "review", line, seatsFree: false }))).toEqual([]);
  });

  // BOS-3879 (Rex's review): the seat alert reads the queue's real seated count against its capacity, so a full queue alarms
  // and says how many places it has, a partly full one still alarms and says how many are taken, and neither says "check slot".
  it("a full line alarms and says every place is taken, from the train's seated count and capacity", () => {
    const line = { event: "hold_started", hold: "train", at: ago(8 * MIN) };
    const [alarm] = judge(facts({ state: "review", line, seatsFree: false, taken: 4, capacity: 4 }), NOW).alarms;
    expect(alarm!.cause).toBe("seat_free");
    expect(alarm!.text).toMatch(/for a place in the merge queue \(all 4 places taken\)/);
    expect(alarm!.text).not.toMatch(/check slot/);
  });

  it("a partly full line still alarms and says how many places are taken", () => {
    const line = { event: "hold_started", hold: "train", at: ago(8 * MIN) };
    const [alarm] = judge(facts({ state: "review", line, seatsFree: true, taken: 2, capacity: 4 }), NOW).alarms;
    expect(alarm!.cause).toBe("seat_free");
    expect(alarm!.text).toMatch(/\(2 of 4 places taken\)/);
  });

  it("an interrupted hold is a deliberate restart wait, not a free place (BOS-4217)", () => {
    const line = { event: "hold_started", hold: "train", why: "interrupted", at: ago(10 * MIN) };
    const v = judge(facts({ state: "review", line, seatsFree: true, taken: 0, capacity: 3 }), NOW);
    expect(v.alarms).toEqual([]);
    expect(v.underWay.join(" ")).toContain("waiting to restart after the server update");
  });

  it("registers its wake as one that is never dropped", () => {
    expect(WAKE_CLASS["priority watch"]).toBe("waiting");
  });
});

describe("priority watch: held on a recorded hold (BOS-1717)", () => {
  const quietReview = { state: "review", lastActiveAt: ago(3 * 60 * MIN), movedBack: { id: "a1", text: "in_progress -> review" } } as const;
  it("raises no alarm for a review ticket held on a waits-on link or system hold", () => {
    expect(causes(facts({ ...quietReview, heldOnRecord: true }))).toEqual([]);
  });
  it("still alarms for the same quiet review ticket when no hold is recorded", () => {
    expect(causes(facts({ ...quietReview, heldOnRecord: false }))).toContain("nothing");
  });
  it("a hold on a ticket that isn't in review doesn't silence the alarm", () => {
    expect(causes(facts({ state: "in_progress", lastActiveAt: ago(3 * 60 * MIN), heldOnRecord: true }))).toContain("nothing");
  });
});

describe("priority watch: merged, waiting for go-live (BOS-1547)", () => {
  const blocked = (over: Partial<Facts> = {}) => facts({ state: "blocked", ...over });
  it("a fresh go-live wait is a step under way, named for the server update, and raises no alarm", () => {
    const v = judge(blocked({ goLive: { wait: "server", since: ago(10 * MIN) } }), NOW);
    expect(v.underWay).toContain("merged, waiting for the server update");
    expect(v.alarms).toEqual([]);
  });
  it("a company that puts its own work live is named for its own deploy", () => {
    expect(judge(blocked({ goLive: { wait: "own", since: ago(10 * MIN) } }), NOW).underWay).toContain("merged, waiting for the company's own deploy");
  });
  it("a long wait tells the CEO once-per-wait, never 'stopped'", () => {
    const v = judge(blocked({ goLive: { wait: "server", since: ago(3 * 60 * MIN) } }), NOW);
    expect(v.alarms.map((a) => a.cause)).toEqual(["go_live_slow"]);
    expect(stopped(v)).toBe(false);
  });
  it("once it is live (no wait) and nothing else is under way, the ordinary rules apply again", () => {
    expect(causes(blocked({ goLive: null }))).toEqual(["nothing"]);
  });
  it("the sweep tells the CEO of a slow wait but never the owner, and drops it when live", async () => {
    ctx = await setup();
    const t = await ctx.ticket("Merged urgent");
    await ctx.db.update(tickets).set({ urgent: true, systemState: "blocked", goLiveWait: "server", goLiveWaitSince: ago(10 * MIN), lastActivityAt: ago(10 * MIN) }).where(eq(tickets.id, t.id));
    expect(await ctx.watch.run(true)).toMatchObject({ checked: 1, told: 0 });
    ctx.advance(3 * 60 * MIN);
    expect(await ctx.watch.run(true)).toMatchObject({ told: 1, ownerTold: 0 });
    expect(ctx.told[0]!.note).toContain("waiting for the server update");
    ctx.advance(OWNER_AFTER_MS + 5 * MIN);
    expect(await ctx.watch.run(true)).toMatchObject({ told: 0, ownerTold: 0 });
    expect(ctx.sent).toHaveLength(0);
    // Live: the wait is cleared and the ticket woken in progress; the watch finds it moving or done.
    await ctx.db.update(tickets).set({ goLiveWait: null, goLiveWaitSince: null, systemState: "done" }).where(eq(tickets.id, t.id));
    expect(await ctx.watch.run(true)).toMatchObject({ checked: 0, cleared: 1 });
  });
});

describe("priority watch: a GitHub CI run the ticket waits for is a step under way (BOS-3410)", () => {
  const quietReview = (over: Partial<Facts> = {}) => facts({ state: "review", lastActiveAt: ago(30 * MIN), ...over });
  it("GitHub's CI before review, 45 minutes in, is under way and raises no alarm (BOS-3367, 3 Dec)", () => {
    const v = judge(quietReview({ githubCi: { since: ago(45 * MIN), commit: "a".repeat(40) } }), NOW);
    expect(v.alarms).toEqual([]);
    expect(v.underWay.join(" ")).toContain("GitHub's CI before review (on aaaaaaaa) running");
  });
  it("without the run, the same quiet review ticket alarms (the old behaviour)", () => {
    expect(causes(quietReview())).toEqual(["nothing"]);
  });
  it("the merge copy's CI wait (newest line row ci_wait_started) is under way too", () => {
    expect(causes(quietReview({ line: { event: "ci_wait_started", at: ago(40 * MIN) } }))).toEqual([]);
  });
  it("a merge-copy CI wait whose end row is the newest row is no longer under way", () => {
    expect(causes(quietReview({ line: { event: "ci_wait_ended", at: ago(10 * MIN) } }))).toEqual(["nothing"]);
  });
  it("a CI run past its usual limit tells the CEO once, as 'slow', never as 'nothing is under way'", () => {
    for (const over of [{ githubCi: { since: ago(CI_RUN_SLOW_MS + MIN), commit: "b".repeat(40) } }, { line: { event: "ci_wait_started", at: ago(CI_RUN_SLOW_MS + MIN) } }] as Array<Partial<Facts>>) {
      const v = judge(quietReview(over), NOW);
      expect(v.alarms.map((a) => a.cause)).toEqual(["ci_slow"]);
      expect(v.alarms[0]!.text).not.toContain("nothing is under way");
      expect(stopped(v)).toBe(false);
    }
  });
  it("a merge-copy start row with no end for longer than the lost-run limit is no longer under way", () => {
    expect(causes(quietReview({ line: { event: "ci_wait_started", at: ago(CI_RUN_SLOW_MS + 31 * MIN) } }))).toEqual(["nothing"]);
  });
  it("the sweep: a running pre-review run is left alone, a slow one tells the CEO once, and an ended one with no move tells 'nothing'", async () => {
    ctx = await setup();
    const c = ctx;
    const t = await c.ticket("Urgent, in GitHub CI");
    await c.db.update(tickets).set({ urgent: true, systemState: "review", lastActivityAt: ago(30 * MIN) }).where(eq(tickets.id, t.id));
    const row = (kind: string, at: Date) => c.db.insert(checkResults).values({ companyId: c.company.id, ticketId: t.id, sha: "c".repeat(40), kind, passed: true, at });
    await row(PREFLIGHT_STARTED_KIND, ago(25 * MIN));
    // Three passes inside the first hour (the 3 Dec shape: three CEO wakes in 25 minutes): none tells.
    for (let i = 0; i < 3; i++) {
      expect(await c.watch.run(true)).toMatchObject({ told: 0 });
      c.advance(10 * MIN);
    }
    expect(c.told).toHaveLength(0);
    // Past 90 minutes: once, as a slow run.
    c.advance(60 * MIN);
    expect(await c.watch.run(true)).toMatchObject({ told: 1, ownerTold: 0 });
    expect(c.told[0]!.note).toContain("GitHub's CI before review");
    expect(c.told[0]!.note).not.toContain("nothing is under way");
    c.advance(5 * MIN);
    expect(await c.watch.run(true)).toMatchObject({ told: 0 });
    // The run ends and the ticket does not move: the ordinary "nothing" alarm.
    await row(PREFLIGHT_KIND, new Date(c.clock().getTime() - MIN));
    expect(await c.watch.run(true)).toMatchObject({ told: 1 });
    expect(c.told[1]!.note).toContain("nothing is under way");
  });
  it("the sweep: the merge copy's CI wait row keeps a quiet review ticket from being told", async () => {
    ctx = await setup();
    const c = ctx;
    const t = await c.ticket("Urgent, merge CI");
    await c.db.update(tickets).set({ urgent: true, systemState: "review", lastActivityAt: ago(30 * MIN) }).where(eq(tickets.id, t.id));
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: MERGE_LINE_KIND, summary: "ci wait", detail: { event: "ci_wait_started", commit: "d".repeat(40) }, at: ago(20 * MIN) });
    expect(await c.watch.run(true)).toMatchObject({ checked: 1, told: 0 });
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: MERGE_LINE_KIND, summary: "ci wait ended", detail: { event: "ci_wait_ended", commit: "d".repeat(40), outcome: "passed", waitedMs: 1 }, at: ago(MIN) });
    expect(await c.watch.run(true)).toMatchObject({ told: 1 });
  });
});

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(opts: { batched?: boolean } = {}) {
  const { db, close } = await openPglite();
  let offset = 0;
  const clock = () => new Date(NOW.getTime() + offset);
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: clock });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const ticket = async (title: string) => (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string; number: number };
  const told: Array<{ ticketId: string; note: string }> = [];
  const sent: Array<{ id: string; title: string; body: string }> = [];
  // BOS-2632: how many of the next CEO wakes / owner notifications fail (a throw, then a null), and what was logged.
  const fail = { ceo: 0, owner: 0 };
  const logs: string[] = [];
  const assigneeWoken: Array<{ agentId: string; ticketId: string; note: string }> = [];
  // BOS-4587: what the runner answers for a ticket's branch head; "offline" throws as an unreachable runner does.
  const branch = { head: null as string | null };
  const watch = priorityWatchService(db, {
    branchHead: async () => {
      if (branch.head === "offline") throw new Error("no runner");
      return branch.head;
    },
    tellCeo: async ({ ticketId, note }) => {
      if (fail.ceo > 0 && fail.ceo--) throw new Error("wake insert failed");
      return { id: String(told.push({ ticketId, note })) };
    },
    log: (m) => logs.push(m),
    // BOS-4404: the app's wiring, assignee first and one CEO wake per CEO_EVERY_MS.
    ...(opts.batched ? { ceoEveryMs: CEO_EVERY_MS, wakeAssignee: async ({ agentId, ticketId, note }: { agentId: string; ticketId: string; note: string }) => ({ id: String(assigneeWoken.push({ agentId, ticketId, note })) }) } : {}),
    notify: async (input) => {
      if (fail.owner > 0 && fail.owner--) return null;
      const row = await built.notes.notify(input);
      if (row) sent.push({ id: row.id, title: input.title, body: input.body });
      return row;
    },
    now: clock,
  });
  return { ...built, db, close, company, ticket, watch, told, sent, fail, logs, assigneeWoken, branch, advance: (ms: number) => (offset += ms), clock };
}

describe("priority watch: assignee first, one CEO wake per 30 minutes (BOS-4404)", () => {
  const urgentQuiet = async (c: NonNullable<typeof ctx>, title: string, assigneeAgentId: string | null = null) => {
    const t = await c.ticket(title);
    await c.db.update(tickets).set({ urgent: true, systemState: "in_progress", assigneeAgentId, lastActivityAt: ago(10 * MIN) }).where(eq(tickets.id, t.id));
    return t;
  };

  it("'nothing under way' wakes the assignee in code; the CEO hears only if that leads nowhere 15 minutes on", async () => {
    ctx = await setup({ batched: true });
    const c = ctx;
    const [zippy] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Zippy", role: "worker", agentKind: "claude" } as never).returning();
    const t = await urgentQuiet(c, "Docker check worker", zippy!.id);
    expect(await c.watch.run(true)).toMatchObject({ told: 0 });
    expect(c.assigneeWoken).toHaveLength(1);
    expect(c.assigneeWoken[0]).toMatchObject({ agentId: zippy!.id, ticketId: t.id });
    // Inside the 15 minutes: no CEO wake and no second assignee wake.
    c.advance(10 * MIN);
    expect(await c.watch.run(true)).toMatchObject({ told: 0 });
    expect(c.assigneeWoken).toHaveLength(1);
    // Past them, still nothing under way: the CEO is told once.
    c.advance(6 * MIN);
    expect(await c.watch.run(true)).toMatchObject({ told: 1 });
    expect(c.told[0]!.note).toContain("nothing is under way");
    expect(c.assigneeWoken).toHaveLength(1);
  });

  it("a ticket with no assignee tells the CEO at once", async () => {
    ctx = await setup({ batched: true });
    await urgentQuiet(ctx, "Unassigned");
    expect(await ctx.watch.run(true)).toMatchObject({ told: 1 });
    expect(ctx.assigneeWoken).toHaveLength(0);
  });

  it("alarms on several tickets in one pass go in one CEO wake, and a new alarm within 30 minutes waits for the next window", async () => {
    ctx = await setup({ batched: true });
    const c = ctx;
    const a = await urgentQuiet(c, "First");
    const b = await urgentQuiet(c, "Second");
    expect(await c.watch.run(true)).toMatchObject({ told: 2 });
    expect(c.told).toHaveLength(1);
    expect(c.told[0]!.note).toContain("2 urgent tickets");
    expect(c.told[0]!.note).toContain('"First"');
    expect(c.told[0]!.note).toContain('"Second"');
    // A third ticket stops 10 minutes later: held back, not a new CEO wake.
    c.advance(10 * MIN);
    await urgentQuiet(c, "Third");
    await c.db.update(tickets).set({ lastActivityAt: new Date(c.clock().getTime() - 10 * MIN) }).where(eq(tickets.id, a.id));
    expect(await c.watch.run(true)).toMatchObject({ told: 0 });
    expect(c.told).toHaveLength(1);
    // Once the 30 minutes are up it goes, alone (the first two were already told).
    c.advance(21 * MIN);
    expect(await c.watch.run(true)).toMatchObject({ told: 1 });
    expect(c.told).toHaveLength(2);
    expect(c.told[1]!.note).toContain('"Third"');
    expect(c.told[1]!.note).not.toContain('"Second"');
    void b;
  });

  it("the CEO's 64 look-only wakes of 17 Dec: a cut-off run whose retry is queued wakes nobody", async () => {
    ctx = await setup({ batched: true });
    const c = ctx;
    const t = await c.ticket("Owner chat retry");
    await c.db.update(tickets).set({ urgent: true, systemState: "in_progress", lastActivityAt: ago(MIN) }).where(eq(tickets.id, t.id));
    const [ceo] = await c.db.select({ id: agents.id }).from(agents).where(eq(agents.role, "ceo"));
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: ceo!.id, ticketId: t.id, startedAt: ago(5 * MIN), endedAt: ago(MIN), outcome: "lost: never started" } as never);
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: ceo!.id, ticketId: t.id, reason: "retry", status: "queued" } as never);
    expect(await c.watch.run(true)).toMatchObject({ told: 0 });
    expect(c.told).toHaveLength(0);
    expect(c.assigneeWoken).toHaveLength(0);
  });
});

describe("priority watch: a run that only looked does not make the stop new again (BOS-4587)", () => {
  type Ctx = NonNullable<typeof ctx>;
  const PASS = 5 * MIN;

  const setupUrgent = async (state: "ready" | "in_progress", assigned: boolean) => {
    ctx = await setup({ batched: true });
    const c = ctx;
    const [zippy] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Zippy", role: "worker", agentKind: "claude" }).returning();
    const [ceo] = await c.db.select({ id: agents.id }).from(agents).where(eq(agents.role, "ceo"));
    const t = await c.ticket("Stopped urgent work");
    await c.db.update(tickets).set({ urgent: true, systemState: state, assigneeAgentId: assigned ? zippy!.id : null, lastActivityAt: ago(10 * MIN) }).where(eq(tickets.id, t.id));
    return { c, t, ceo: ceo!.id, zippy: zippy!.id };
  };
  const run = (c: Ctx, agentId: string, ticketId: string, over: Partial<typeof runs.$inferInsert> = {}) =>
    c.db.insert(runs).values({ companyId: c.company.id, agentId, ticketId, origin: PRIORITY_WATCH_REASON, startedAt: c.clock(), ...over }).returning().then((r) => r[0]!);
  const ended = (c: Ctx, over: Partial<typeof runs.$inferInsert> = {}) => ({ endedAt: c.clock(), outcome: "end_turn", changedAnything: false, ...over });
  const passes = async (c: Ctx, n: number) => {
    for (let i = 0; i < n; i++) {
      c.advance(PASS);
      await c.watch.run(true);
    }
  };

  it("6 hours of passes on one unmoved urgent ticket, every watch run changing nothing: CEO once, assignee once, owner once", async () => {
    const { c, t, ceo, zippy } = await setupUrgent("ready", true);
    let queued: string[] = [];
    let live: string[] = [];
    let ceoSeen = 0;
    let assigneeSeen = 0;
    for (let pass = 0; pass < (6 * 60 * MIN) / PASS; pass++) {
      // Each wake goes: queued, then the automatic start and a live run, then an end that changed nothing.
      for (const id of live) await c.db.update(runs).set(ended(c)).where(eq(runs.id, id));
      live = [];
      for (const agentId of queued) {
        await systemMoveTicket(c.db, { ticketId: t.id, from: ["backlog", "ready"], to: "in_progress", reason: STARTED_ON_WAKE, now: c.clock() });
        await c.db.delete(wakes).where(eq(wakes.agentId, agentId));
        live.push((await run(c, agentId, t.id)).id);
      }
      queued = [];
      await c.watch.run(true);
      if (c.told.length > ceoSeen) queued.push(ceo);
      if (c.assigneeWoken.length > assigneeSeen) queued.push(zippy);
      ceoSeen = c.told.length;
      assigneeSeen = c.assigneeWoken.length;
      for (const agentId of queued) await c.db.insert(wakes).values({ companyId: c.company.id, agentId, ticketId: t.id, reason: PRIORITY_WATCH_REASON, status: "queued", createdAt: c.clock() });
      c.advance(PASS);
    }
    expect({ ceo: c.told.length, assignee: c.assigneeWoken.length, owner: c.sent.length }).toEqual({ ceo: 1, assignee: 1, owner: 1 });
  });

  it("nothing changed since the CEO's look: the watch raises no CEO wake, so no model run launches", async () => {
    const { c, t, ceo } = await setupUrgent("in_progress", false);
    await c.watch.run(true);
    expect(c.told).toHaveLength(1);
    const look = await run(c, ceo, t.id);
    await passes(c, 1);
    await c.db.update(runs).set(ended(c, { changeKind: "note" })).where(eq(runs.id, look.id));
    await passes(c, 24);
    expect(c.told).toHaveLength(1);
  });

  it("a state change and then a new stop reaches the CEO again", async () => {
    const { c, t } = await setupUrgent("in_progress", false);
    await c.watch.run(true);
    await systemMoveTicket(c.db, { ticketId: t.id, from: ["in_progress"], to: "review", reason: "carried on", now: c.clock() });
    await passes(c, 8);
    expect(c.told).toHaveLength(2);
    expect(c.told[1]!.note).toContain("nothing is under way (review");
  });

  it("a run that changed something and then a new stop reaches the CEO and the assignee again", async () => {
    const { c, t, zippy } = await setupUrgent("in_progress", true);
    // Past the hour in which one agent isn't woken twice.
    await passes(c, 16);
    expect({ ceo: c.told.length, assignee: c.assigneeWoken.length }).toEqual({ ceo: 1, assignee: 1 });
    await run(c, zippy, t.id, ended(c, { changedAnything: true, changeKind: "wiki_write" }));
    await passes(c, 16);
    expect({ ceo: c.told.length, assignee: c.assigneeWoken.length }).toEqual({ ceo: 2, assignee: 2 });
  });

  // A first stop, told to everyone who hears one: the assignee, the CEO, then the owner.
  const toldOnce = async () => {
    const s = await setupUrgent("in_progress", true);
    await passes(s.c, 16);
    expect(counts(s.c)).toEqual({ ceo: 1, assignee: 1, owner: 1 });
    return s;
  };
  const counts = (c: Ctx) => ({ ceo: c.told.length, assignee: c.assigneeWoken.length, owner: c.sent.length });
  const book = (c: Ctx, ticketId: string, set: Partial<typeof tickets.$inferInsert>) => c.db.update(tickets).set(set).where(eq(tickets.id, ticketId));
  const card = (c: Ctx, ticketId: string, kind: "question" | "permission") =>
    c.db.insert(decisions).values({ companyId: c.company.id, kind, question: "Carry on?", options: ["Yes", "No"], recommendedOption: "Yes", context: { ticketId } }).returning().then((r) => r[0]!.id);
  const answer = (c: Ctx, id: string) => c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, id));
  const later = (c: Ctx, ms: number) => new Date(c.clock().getTime() + ms);

  it.each([
    ["a booked re-check (monitorAt)", async (c: Ctx, id: string) => (await book(c, id, { monitorAt: later(c, 120 * MIN), monitorNote: "re-check" }), async () => {})],
    ["a blocked-until date", async (c: Ctx, id: string) => (await book(c, id, { systemState: "blocked", blockedUntil: later(c, 120 * MIN) }), async () => {})],
    ["Boss Man's own card", async (c: Ctx, id: string) => {
      const d = await card(c, id, "question");
      return async () => void (await answer(c, d));
    }],
  ])("%s that lapses with nothing done is a new stop, told again once", async (_n, hold) => {
    const { c, t } = await toldOnce();
    const end = await hold(c, t.id);
    await passes(c, 2);
    await end();
    await passes(c, 48);
    expect(counts(c)).toEqual({ ceo: 2, assignee: 2, owner: 2 });
  });

  it("Boss Man's own carry-on booking and a permission card do not make the stop new", async () => {
    const { c, t } = await toldOnce();
    for (let i = 0; i < 2; i++) {
      await book(c, t.id, { monitorAt: later(c, 15 * MIN), monitorNote: CARRY_ON_NOTE });
      await passes(c, 4);
      const d = await card(c, t.id, "permission");
      await passes(c, 4);
      await answer(c, d);
      await passes(c, 16);
    }
    expect(counts(c)).toEqual({ ceo: 1, assignee: 1, owner: 1 });
  });

  it("a run that only committed is a move: the next stop reaches the assignee, the CEO and the owner again", async () => {
    const { c, t, zippy } = await setupUrgent("in_progress", true);
    await book(c, t.id, { branch: "bossman/x" });
    c.branch.head = "a".repeat(40);
    await passes(c, 16);
    expect(counts(c)).toEqual({ ceo: 1, assignee: 1, owner: 1 });
    // A runner that can't be asked says nothing about the branch.
    c.branch.head = "offline";
    await passes(c, 4);
    c.branch.head = "a".repeat(40);
    await passes(c, 16);
    expect(counts(c)).toEqual({ ceo: 1, assignee: 1, owner: 1 });
    await run(c, zippy, t.id, ended(c));
    c.branch.head = "b".repeat(40);
    await passes(c, 16);
    expect(counts(c)).toEqual({ ceo: 2, assignee: 2, owner: 2 });
  });

  it("event alarms never push 'nothing' out of the keys already told", async () => {
    const { c, t, zippy } = await toldOnce();
    // More cut-off runs than the 20 keys kept, one per CEO window.
    for (let i = 0; i < 24; i++) {
      await run(c, zippy, t.id, ended(c, { outcome: "interrupted" }));
      await passes(c, CEO_EVERY_MS / PASS);
    }
    expect(c.told.filter((x) => x.note.includes("cut off")).length).toBeGreaterThan(20);
    expect(c.told.filter((x) => x.note.includes("nothing is under way"))).toHaveLength(1);
  });

  it("a CEO watch run that changed something elsewhere, or a nudge-only run, does not make this stop new", async () => {
    const { c, t, ceo, zippy } = await setupUrgent("in_progress", false);
    await c.watch.run(true);
    await run(c, ceo, t.id, ended(c, { changedAnything: true, changeKind: "ticket_created" }));
    await run(c, zippy, t.id, ended(c, { origin: "nudge", changedAnything: true, changeKind: "nudge" }));
    await passes(c, 24);
    expect(c.told).toHaveLength(1);
  });

  it("a CEO watch run that is cut off having changed nothing raises nothing", async () => {
    const { c, t, ceo } = await setupUrgent("in_progress", false);
    await c.watch.run(true);
    for (let i = 0; i < 3; i++) {
      await run(c, ceo, t.id, ended(c, { outcome: "interrupted" }));
      await passes(c, 8);
    }
    expect(c.told).toHaveLength(1);
  });

  it("a newly assigned agent is woken, even within an hour of the last wake", async () => {
    const { c, t, zippy } = await setupUrgent("in_progress", true);
    await c.watch.run(true);
    const [ada] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Ada", role: "worker", agentKind: "claude" }).returning();
    await c.db.update(tickets).set({ assigneeAgentId: ada!.id }).where(eq(tickets.id, t.id));
    await passes(c, 2);
    expect(c.assigneeWoken.map((x) => x.agentId)).toEqual([zippy, ada!.id]);
  });
});

describe("priority watch: the sweep", () => {
  it("BOS-2632: a CEO wake or owner notification that fails is logged and sent on the next pass, then never again", async () => {
    ctx = await setup();
    const t = await ctx.ticket("Docker check worker");
    await ctx.db.update(tickets).set({ urgent: true, systemState: "in_progress", lastActivityAt: ago(10 * MIN) }).where(eq(tickets.id, t.id));
    ctx.fail.ceo = 1;
    expect(await ctx.watch.run(true)).toMatchObject({ told: 0 });
    expect(ctx.logs.join("\n")).toContain("wake insert failed");
    ctx.advance(5 * MIN);
    expect(await ctx.watch.run(true)).toMatchObject({ told: 1 });
    ctx.advance(5 * MIN);
    expect(await ctx.watch.run(true)).toMatchObject({ told: 0 });
    expect(ctx.told).toHaveLength(1);
    ctx.fail.owner = 1;
    ctx.advance(OWNER_AFTER_MS);
    expect(await ctx.watch.run(true)).toMatchObject({ ownerTold: 0 });
    expect(ctx.logs).toHaveLength(2);
    ctx.advance(5 * MIN);
    expect(await ctx.watch.run(true)).toMatchObject({ ownerTold: 1 });
    ctx.advance(5 * MIN);
    expect(await ctx.watch.run(true)).toMatchObject({ ownerTold: 0, told: 0 });
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.told).toHaveLength(1);
  });

  it("tells the CEO once for a stop, the owner once 15 minutes later, and clears the owner's card when it moves", async () => {
    ctx = await setup();
    const t = await ctx.ticket("Docker check worker");
    // The clock starts at NOW; the ticket's own activity timestamp is 10 minutes before it.
    await ctx.db.update(tickets).set({ urgent: true, systemState: "in_progress", lastActivityAt: ago(10 * MIN) }).where(eq(tickets.id, t.id));
    // Not urgent and not done: another ticket is never watched.
    await ctx.ticket("Ordinary work");

    expect(await ctx.watch.run(true)).toMatchObject({ checked: 1, told: 1, ownerTold: 0 });
    expect(ctx.told).toHaveLength(1);
    expect(ctx.told[0]!.note).toContain("nothing is under way");

    // Same stop, next pass: no second CEO wake, and the owner is not told yet.
    ctx.advance(5 * MIN);
    expect(await ctx.watch.run(true)).toMatchObject({ told: 0, ownerTold: 0 });
    expect(ctx.told).toHaveLength(1);

    // 15 minutes after the first alarm: the owner hears, once.
    ctx.advance(OWNER_AFTER_MS);
    expect(await ctx.watch.run(true)).toMatchObject({ ownerTold: 1 });
    ctx.advance(5 * MIN);
    expect(await ctx.watch.run(true)).toMatchObject({ ownerTold: 0 });
    expect(ctx.sent).toHaveLength(1);

    // A check job starts: the ticket is moving, the notification is read, and the stop is over.
    await ctx.db.insert(checkJobs).values({ companyId: ctx.company.id, projectId: (await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.projectId, ticketId: t.id, kind: "pre_review", commit: "abc", tree: "def", state: "running" });
    expect(await ctx.watch.run(true)).toMatchObject({ cleared: 1, told: 0 });
    const [n] = await ctx.db.select().from(notifications).where(eq(notifications.id, ctx.sent[0]!.id));
    expect(n!.readAt).not.toBeNull();
  });

  it("an urgent review ticket held on an open waits-on link or an open system hold is left alone; with the hold closed it alarms again (BOS-1717)", async () => {
    ctx = await setup();
    const c = ctx;
    const quiet = async (title: string) => {
      const t = await c.ticket(title);
      await c.db.update(tickets).set({ urgent: true, systemState: "review", lastActivityAt: ago(3 * 60 * MIN) }).where(eq(tickets.id, t.id));
      return t;
    };
    const blocker = await c.ticket("What it waits on");
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, blocker.id));
    const onLink = await quiet("Held on a waits-on link");
    await c.db.insert(ticketDependencies).values({ blockedTicketId: onLink.id, blockerTicketId: blocker.id });
    const onHold = await quiet("Held on a system hold");
    await ensureSystemHold(c.db, onHold.id, [blocker.id], "waits on another ticket");
    const control = await quiet("No hold recorded");
    const told = async () => (c.told.map((x) => x.ticketId));
    await c.watch.run(true);
    // Only the ticket with no recorded hold is told to the CEO.
    expect(await told()).toEqual([control.id]);
    // Close the system hold and finish the link: both alarm like the control.
    await closeHold(c.db, (await openHold(c.db, onHold.id))!, "released", "test");
    await c.db.update(tickets).set({ systemState: "done", mergeCommit: "c".repeat(40) }).where(eq(tickets.id, blocker.id));
    c.told.length = 0;
    await c.watch.run(true);
    // (The control was told on the first pass and isn't told twice for the same stop.)
    expect((await told()).sort()).toEqual([onLink.id, onHold.id].sort());
  });

  it("an urgent Ready ticket whose wake waits 30 minutes behind a busy agent wakes the CEO once, naming the agent, the run and the free foreground agents (BOS-1635)", async () => {
    ctx = await setup();
    const c = ctx;
    const [dylan] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Dylan", title: "Background Developer", role: "worker", agentKind: "claude" }).returning();
    await c.db.insert(agents).values({ companyId: c.company.id, name: "Ada", title: "Developer", role: "worker", agentKind: "claude" });
    await c.db.insert(agents).values({ companyId: c.company.id, name: "Bea", title: "Background Developer", role: "worker", agentKind: "claude" });
    const long = await c.ticket("Long low-priority job");
    const t = await c.ticket("Main's CI is failing");
    await c.db.update(tickets).set({ assigneeAgentId: dylan!.id }).where(eq(tickets.id, long.id));
    await c.db.update(tickets).set({ urgent: true, systemState: "ready", assigneeAgentId: dylan!.id, lastActivityAt: ago(MIN) }).where(eq(tickets.id, t.id));
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: dylan!.id, ticketId: long.id, startedAt: ago(100 * MIN) });
    const held = async (heldFor: number) => {
      await c.db.delete(wakes).where(eq(wakes.ticketId, t.id));
      await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dylan!.id, ticketId: t.id, reason: "assigned", status: "queued", statusReason: HELD_AGENT, createdAt: ago(heldFor) });
    };
    // Held 29 minutes: not yet.
    await held(29 * MIN);
    await c.watch.run(true);
    expect(c.told.filter((x) => x.note.includes("is busy"))).toHaveLength(0);
    // Held 31 minutes: the CEO hears once, with the agent, the run, and the free foreground agent (not the background one).
    await held(31 * MIN);
    await c.watch.run(true);
    const heard = c.told.filter((x) => x.note.includes("is busy"));
    expect(heard).toHaveLength(1);
    expect(heard[0]!.note).toContain("Dylan is busy");
    expect(heard[0]!.note).toContain("Long low-priority job");
    expect(heard[0]!.note).toContain("Ada (Developer)");
    expect(heard[0]!.note).not.toContain("Bea");
    // Later passes on the same held wake say nothing more.
    c.advance(10 * MIN);
    await c.watch.run(true);
    expect(c.told.filter((x) => x.note.includes("is busy"))).toHaveLength(1);
  });

  it("a non-urgent ticket held behind a busy agent does not wake the CEO (BOS-1635)", async () => {
    ctx = await setup();
    const c = ctx;
    const [dylan] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Dylan", role: "worker", agentKind: "claude" }).returning();
    const t = await c.ticket("Ordinary work");
    await c.db.update(tickets).set({ systemState: "ready", assigneeAgentId: dylan!.id }).where(eq(tickets.id, t.id));
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: dylan!.id, ticketId: t.id, reason: "assigned", status: "queued", statusReason: HELD_AGENT, createdAt: ago(90 * MIN) });
    expect(await c.watch.run(true)).toMatchObject({ checked: 0, told: 0 });
  });

  it("a cut-off run is told to the CEO with the run's outcome, and a ticket with a live run is left alone", async () => {
    ctx = await setup();
    const t = await ctx.ticket("Urgent thing");
    await ctx.db.update(tickets).set({ urgent: true, systemState: "in_progress", lastActivityAt: ago(MIN) }).where(eq(tickets.id, t.id));
    await ctx.db.insert(runs).values({ companyId: ctx.company.id, ticketId: t.id, startedAt: ago(30 * MIN), endedAt: ago(2 * MIN), outcome: "interrupted" });
    await ctx.watch.run(true);
    expect(ctx.told).toHaveLength(1);
    expect(ctx.told[0]!.note).toContain("cut off (interrupted");
    ctx.told.length = 0;
    await ctx.db.insert(runs).values({ companyId: ctx.company.id, ticketId: t.id, startedAt: ago(MIN) });
    // A live run is not progress, so the episode is kept (BOS-4587).
    expect(await ctx.watch.run(true)).toMatchObject({ told: 0, cleared: 0 });
  });

  it("BOS-4217: a cause change in a train wait keeps the wait's first start and alarm key, across more than six rows", async () => {
    ctx = await setup();
    const c = ctx;
    const t = await c.ticket("Urgent, seat wait");
    await c.db.update(tickets).set({ urgent: true, systemState: "review", lastActivityAt: ago(30 * MIN) }).where(eq(tickets.id, t.id));
    const m = (min: number) => new Date(NOW.getTime() - min * MIN);
    const row = (event: string, at: Date, hold?: string, why?: string) =>
      c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: MERGE_LINE_KIND, summary: event, detail: { event, ...(hold ? { hold } : {}), ...(why ? { why } : {}) }, at });
    await row("hold_started", m(20), "train", "slots_full");
    let prev = 20;
    for (const [min, why] of [[17, "update_hold"], [14, "slots_full"], [11, "update_hold"], [8, "slots_full"]] as const) {
      await row("hold_ended", new Date(m(prev).getTime() + 1), "train");
      await row("hold_started", m(min), "train", why);
      prev = min;
    }
    await row("hold_ended", new Date(m(prev).getTime() + 1), "train");
    await row("hold_started", m(2), "train", "update_hold");
    // The newest row is two minutes old, but the unbroken wait began twenty minutes ago: it alarms once.
    expect(await c.watch.run(true)).toMatchObject({ told: 1, ownerTold: 0, cleared: 0 });
    expect(c.told[0]!.note).toContain("for a place in the merge queue");
    // Another cause change does not restart the wait, move the mark, or wake the CEO again for the same key: the
    // owner's escalation still fires past OWNER_AFTER_MS.
    await row("hold_ended", new Date(m(1).getTime() + 1), "train");
    await row("hold_started", new Date(m(1).getTime() + 2), "train", "slots_full");
    c.advance(OWNER_AFTER_MS);
    expect(await c.watch.run(true)).toMatchObject({ told: 0, cleared: 0, ownerTold: 1 });
    expect(c.told).toHaveLength(1);
    expect(c.sent).toHaveLength(1);
  });

  it("BOS-4217/BOS-4587: a restart's interrupted hold row is not movement, so a stopped urgent ticket's owner is still told once", async () => {
    ctx = await setup();
    const c = ctx;
    const t = await c.ticket("Urgent, restart wait");
    await c.db.update(tickets).set({ urgent: true, systemState: "review", lastActivityAt: ago(30 * MIN) }).where(eq(tickets.id, t.id));
    const m = (min: number) => new Date(NOW.getTime() - min * MIN);
    const row = (event: string, at: Date, hold?: string, why?: string) =>
      c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: MERGE_LINE_KIND, summary: event, detail: { event, ...(hold ? { hold } : {}), ...(why ? { why } : {}) }, at });
    await row("attempt", m(30));
    expect(await c.watch.run(true)).toMatchObject({ told: 1, ownerTold: 0, cleared: 0 });
    // The restart sweep writes an interrupted train hold and starting again writes a passive attempt row: neither is movement.
    await row("hold_started", m(10), "train", "interrupted");
    await row("attempt", m(9));
    c.advance(OWNER_AFTER_MS);
    expect(await c.watch.run(true)).toMatchObject({ told: 0, cleared: 0, ownerTold: 1 });
    expect(c.sent).toHaveLength(1);
  });

  it("review -> blocked made by the merge (merged, waiting for go-live) raises nothing; the same move with no merge still alarms (BOS-1774)", async () => {
    ctx = await setup();
    const c = ctx;
    const move = async (title: string, merged: boolean) => {
      const t = await c.ticket(title);
      await c.db.update(tickets).set({ urgent: true, systemState: "blocked", lastActivityAt: ago(MIN), goLiveWait: "server", goLiveWaitSince: ago(2 * MIN), ...(merged ? { mergedAt: ago(2 * MIN) } : {}) }).where(eq(tickets.id, t.id));
      await c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: "state", summary: "review -> blocked", at: ago(2 * MIN) });
      return t;
    };
    const mergedMove = await move("Merged, waiting", true);
    const plainMove = await move("Blocked from review, no merge", false);
    await c.watch.run(true);
    expect(c.told.map((x) => x.ticketId)).toEqual([plainMove.id]);
    expect(c.told[0]!.note).toContain("moved backwards (review -> blocked)");
    expect(mergedMove.id).not.toBe(plainMove.id);
  });
});
