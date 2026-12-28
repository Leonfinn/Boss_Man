import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { shareHeldReason } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, fundingSources, reviewRequests, runs, settings, ticketDependencies, tickets, wakes, watchdogActions, watchdogFlags } from "../src/db/schema.js";
import { WATCHDOG_REWAKE_REASON } from "../src/services/watchdog.js";

// Rules 3 and 4 of the idle-capacity rules (BOS-659): the company is under-used while work waits, so the CEO is
// told. The company's run limit is 10 here, so rule 3 fires below 9 busy and rule 4 below 8 busy for 20 minutes.

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  let clock = new Date();
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, company: 10, instance: 10 }, workspaceRoot: "/ws", now: () => clock });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const companyId = co.company.id;
  const sm = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Scrum Master" })).json() as { id: string };
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  const ago = (minutes: number) => new Date(clock.getTime() - minutes * 60_000);
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId, projectId: project.id, title: "Add rate limiting", systemState: "ready", assigneeAgentId: dev.id, stateChangedAt: ago(10), ...patch }).returning())[0]!;
  // These tests read the rules through the Scrum Master's hand-off, so Boss Man's own fixed steps (BOS-3448) are off here.
  const switchOn = async (extra: Record<string, unknown> = {}) => {
    const r = await req("PATCH", `/api/companies/${companyId}/watchdog`, { scrumMasterAgentId: sm.id, enabled: true, fixedSteps: false, ...extra });
    expect(r.statusCode).toBe(200);
    return r.json();
  };
  // Occupy n company slots with live work runs.
  const busy = async (n: number) => {
    for (let i = 0; i < n; i++) await db.insert(runs).values({ companyId, agentId: dev.id, purpose: "work", startedAt: ago(1) });
  };
  const cards = () => db.select().from(decisions).where(eq(decisions.dedupeKey, `spare-capacity:${companyId}`));
  // End the busy runs so the next sweep sees the company idle again.
  const free = async () => {
    await db.update(runs).set({ endedAt: clock }).where(and(eq(runs.companyId, companyId), isNull(runs.endedAt)));
  };
  const smWakes = () => db.select().from(wakes).where(eq(wakes.agentId, sm.id));
  return { ...built, db, close, req, companyId, sm, dev, ceo: ceo!, project, advance, ago, ticket, switchOn, busy, free, cards, smWakes, now: () => clock };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

describe("idle-capacity rules 3 and 4 (BOS-659)", () => {
  it("rules 3 and 4 follow the company's run limit, not a hardcoded 10", async () => {
    await ctx.switchOn();
    // 8 of 10 busy with work waiting: not rule 3 (needs fewer than 9), and rule 4 needs the whole 20 minutes.
    await ctx.busy(8);
    await ctx.ticket({ title: "Ready but not running", stateChangedAt: ctx.ago(120) });
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(0);
  });

  it("rule 3: one slot short of full with only merges left wakes the CEO at once, listing the idle agents", async () => {
    await ctx.switchOn();
    await ctx.busy(8); // 8 busy, 2 free, limit 10: fewer than 9 → rule 3.
    await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: "Gone Away", role: "worker", agentKind: "claude", paused: true, retiredAt: new Date() } as never);
    const merging = await ctx.ticket({ title: "Shipped work", systemState: "review" });
    await ctx.watchdog.run();
    const [card] = await ctx.cards();
    expect(card).toBeTruthy();
    expect(card!.question).toContain("8 of a limit of 10 run slots are busy");
    expect(card!.question).toContain("only work left is waiting to merge");
    expect(card!.question).toContain("Idle agents");
    expect(card!.question).toContain("Developer");
    expect(card!.question).not.toContain("Gone Away");
    expect(card!.question).toContain("Waiting to merge");
    void merging;
    expect((await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "spare_capacity_alert")))).toHaveLength(1);
  });

  it("rule 3: also fires when the only work is parked on a booked check, and lists it (BOS-667)", async () => {
    await ctx.switchOn();
    await ctx.busy(8); // 8 busy, 2 free, limit 10: fewer than 9 → rule 3.
    // The agent's only ticket is in progress but parked on a check it booked: it could take other work.
    await ctx.ticket({ title: "Waiting on a booked check", systemState: "in_progress", monitorAt: new Date(ctx.now().getTime() + 60 * 60_000) });
    await ctx.watchdog.run();
    const [card] = await ctx.cards();
    expect(card).toBeTruthy();
    expect(card!.question).toContain("only work left is waiting to merge or parked on a booked check");
    expect(card!.question).toContain("Parked on a booked check");
    expect(card!.question).toContain("Developer");
    expect((await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "spare_capacity_alert")))).toHaveLength(1);
  });

  it("rule 3: also fires when the only work is parked on a blocked_until wait", async () => {
    await ctx.switchOn();
    await ctx.busy(8);
    await ctx.ticket({ title: "Waiting on a deploy", systemState: "blocked", blockedUntil: new Date(ctx.now().getTime() + 60 * 60_000) });
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(1);
  });

  it("rule 3: does not fire when there is still open or unstarted work to hand out", async () => {
    await ctx.switchOn();
    await ctx.busy(8); // fewer than 9 → rule 3's count.
    await ctx.ticket({ title: "Waiting on a booked check", systemState: "in_progress", monitorAt: new Date(ctx.now().getTime() + 60 * 60_000) });
    await ctx.ticket({ title: "Ready but not running", stateChangedAt: ctx.ago(5) });
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(0);
  });

  it("rule 4: under eight busy for twenty minutes while ready work waits wakes the CEO once, then not again until it clears", async () => {
    await ctx.switchOn();
    await ctx.busy(2); // 2 busy, 8 free: below 8 → rule 4's count, but not for 20 minutes yet.
    await ctx.ticket({ title: "Ready but not running", stateChangedAt: ctx.ago(120) });
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(0);
    ctx.advance(10);
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(0);
    ctx.advance(11); // 21 minutes below the mark.
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(1);
    // Still low on the next check: not woken again for the same stretch.
    ctx.advance(30);
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(1);
    expect((await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "spare_capacity_alert")))).toHaveLength(1);
  });

  it("rule 4 (BOS-3890): a Backlog ticket waiting on a link is not work to hand out, a free one is", async () => {
    await ctx.switchOn();
    await ctx.busy(2);
    const blocker = await ctx.ticket({ title: "Blocker", systemState: "in_progress" });
    const waiting = await ctx.ticket({ title: "Waits its turn", systemState: "backlog" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waiting.id, blockerTicketId: blocker.id });
    await ctx.watchdog.run();
    ctx.advance(21);
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(0);
    await ctx.ticket({ title: "Free to start", systemState: "backlog" });
    await ctx.watchdog.run();
    const [card] = await ctx.cards();
    expect(card!.question).toContain("Free to start");
    expect(card!.question).not.toContain("Waits its turn");
  });

  it("rule 3 alerts on the first sweep, and again on a later quiet stretch after the company has been busy (latch clears)", async () => {
    await ctx.switchOn();
    await ctx.busy(8); // first sweep has no prior low-time, so `since` is null when rule 3 fires.
    await ctx.ticket({ title: "Shipped work", systemState: "review" });
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "spare_capacity_alert")))).toHaveLength(1);
    // The company gets busy again: the stretch clears, so the latch must not stay on.
    await ctx.free();
    await ctx.busy(9); // full enough that neither rule fires → reset.
    ctx.advance(5);
    await ctx.watchdog.run();
    // Quiet again, only merges left: a second alert must reach the CEO.
    await ctx.free();
    await ctx.busy(8);
    ctx.advance(5);
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "spare_capacity_alert")))).toHaveLength(2);
  });

  it("raises a new spare-capacity card after a busy stretch even when the last one was answered (BOS-4788)", async () => {
    await ctx.switchOn();
    await ctx.busy(8);
    await ctx.ticket({ title: "Shipped work", systemState: "review" });
    await ctx.watchdog.run();
    await ctx.db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: ctx.now() }).where(eq(decisions.id, (await ctx.cards())[0]!.id));
    const open = async () => (await ctx.db.select().from(decisions)).filter((d) => d.status === "open" && d.question.includes("run slots are busy"));
    const busyThenQuiet = async (minutes: number) => {
      await ctx.free();
      await ctx.busy(9);
      ctx.advance(minutes);
      await ctx.watchdog.run();
      await ctx.free();
      await ctx.busy(8);
      ctx.advance(5);
      await ctx.watchdog.run();
    };
    await busyThenQuiet(5);
    expect(await open()).toHaveLength(0);
    // Still quiet once the hour is over: the refused raise must not have counted as telling the CEO.
    ctx.advance(60);
    await ctx.watchdog.run();
    expect(await open()).toHaveLength(1);
  });

  it("stays quiet when the company is busy enough, or nothing is waiting", async () => {    await ctx.switchOn();
    // 9 busy (rule 3/4 clear) with ready work waiting: nothing to say.
    await ctx.busy(9);
    await ctx.ticket({ title: "Ready but not running", stateChangedAt: ctx.ago(120) });
    ctx.advance(30);
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(0);
  });

  describe("agents whose work waits for the company's share of a subscription (BOS-4676)", () => {
    /** Developer's ready ticket is held on the plan; a Tester with a ready ticket of its own is on `tester`. */
    const heldDeveloper = async (tester: "own login" | "same plan" | "same plan, other model") => {
      await ctx.switchOn();
      const [plan] = await ctx.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
      const on = (model: string) => ({ fundingSourceId: plan!.id, model });
      const { id: testerId } = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Tester" })).json() as { id: string };
      for (const id of [ctx.dev.id, ctx.sm.id]) await ctx.db.update(agents).set(on("claude-opus-5-5")).where(eq(agents.id, id));
      if (tester !== "own login") await ctx.db.update(agents).set(on(tester === "same plan" ? "claude-opus-5-5" : "claude-sonnet-5-5")).where(eq(agents.id, testerId));
      const held = await ctx.ticket({ title: "Held by the share" });
      await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: held.id, reason: "assigned", status: "deferred", statusReason: shareHeldReason({ company: "App Co", plan: "Claude Max", why: "over_share", lending: true }) });
      await ctx.ticket({ title: "Free to start", assigneeAgentId: testerId });
      await ctx.watchdog.run();
      ctx.advance(21);
      await ctx.watchdog.run();
      return (await ctx.cards()).map((c) => c.question);
    };

    it.each(["own login", "same plan, other model"] as const)("the CEO is still told about an idle agent on its %s, and not about the held one", async (tester) => {
      const [question, ...more] = await heldDeveloper(tester);
      expect(more).toEqual([]);
      expect(question).toContain("Idle agents (no run going)");
      expect(question).toContain("Tester");
      expect(question).toContain("Free to start");
      expect(question).not.toContain("Developer");
      expect(question).not.toContain("Held by the share");
    });

    it("quiet when a new ticket would only wait too, and the stretch starts afresh after the hold", async () => {
      expect(await heldDeveloper("same plan")).toEqual([]);
      const spareAt = async () => (await ctx.db.select({ at: companies.watchdogSpareAt }).from(companies).where(eq(companies.id, ctx.companyId)))[0]!.at;
      expect(await spareAt()).toBeNull();
      await ctx.db.update(wakes).set({ status: "queued", statusReason: null }).where(eq(wakes.agentId, ctx.dev.id));
      await ctx.watchdog.run();
      expect(await spareAt()).toEqual(ctx.now());
    });
  });

  it("says nothing was sent in record-only mode, and writes the rehearsal down instead", async () => {
    await ctx.switchOn({ recordOnly: true });
    await ctx.busy(8);
    await ctx.ticket({ title: "Shipped work", systemState: "review" });
    await ctx.watchdog.run();
    expect(await ctx.cards()).toHaveLength(0);
    expect((await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "record_spare_capacity_alert")))).toHaveLength(1);
  });
});

describe("rule 1 and 2 hand-offs reach the Scrum Master (BOS-659)", () => {
  it("rule 1: an in-progress ticket the agent never ran is handed to the Scrum Master, and again only after a run re-wakes it", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Never started", systemState: "in_progress", stateChangedAt: ctx.ago(20) });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    // Still idle on the next check: one flag, one hand-off, not a second wake.
    ctx.advance(5);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    // The agent starts a run: the flag clears.
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, purpose: "work", startedAt: ctx.now() });
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags)).filter((f) => f.status === "open")).toHaveLength(0);
  });

  it("rule 1b: an agent that picked the ticket up and whose run then ended is handed over at the short limit (live follow-up)", async () => {
    await ctx.switchOn();
    // The real live shape: the scheduler moved the ticket in progress 40 min ago, the run started just after
    // and ended normally 20 min ago, and nothing has happened since. Before the fix this fell through to the
    // 45-minute grace and the two-hour long rule, so half the slots sat empty for hours.
    const t = await ctx.ticket({ title: "Picked up then let go", systemState: "in_progress", stateChangedAt: ctx.ago(40) });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, purpose: "work", startedAt: ctx.ago(39), endedAt: ctx.ago(20), outcome: "end_turn" });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    const flags = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id));
    expect(flags.map((f) => f.rule)).toEqual(["idle_agent"]);
  });

  it("rule 2: a ready ticket released from a finished blocker and never run is handed to the Scrum Master", async () => {
    await ctx.switchOn();
    const blocker = await ctx.ticket({ title: "Blocker", systemState: "done", stateChangedAt: ctx.ago(30) });
    const released = await ctx.ticket({ title: "Was blocked", stateChangedAt: ctx.ago(30) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: released.id, blockerTicketId: blocker.id });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    const flags = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, released.id));
    expect(flags.map((f) => f.rule)).toEqual(["unstarted"]);
  });

  it("rule 2 (BOS-2875): not flagged while the assignee is at their in-progress limit, flagged once they have room", async () => {
    await ctx.switchOn();
    const blocker = await ctx.ticket({ title: "Blocker", systemState: "done", stateChangedAt: ctx.ago(30) });
    const busyA = await ctx.ticket({ title: "Busy A", systemState: "in_progress", stateChangedAt: ctx.ago(5) });
    const busyB = await ctx.ticket({ title: "Busy B", systemState: "in_progress", stateChangedAt: ctx.ago(5) });
    const released = await ctx.ticket({ title: "Was blocked", stateChangedAt: ctx.ago(30) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: released.id, blockerTicketId: blocker.id });
    // Keep the two busy tickets quiet (a scheduled check is a plan; a live run would park them as "busy elsewhere", which frees the limit).
    for (const b of [busyA, busyB]) await ctx.db.update(tickets).set({ monitorAt: ctx.ago(-60) }).where(eq(tickets.id, b.id));
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, released.id))).toHaveLength(0);
    // One of them finishes: the assignee has room, so the ticket that did not start is flagged.
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, busyB.id));
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, released.id))).map((f) => f.rule)).toEqual(["unstarted"]);
  });

  it("rule 2 (BOS-4003): merge-queue start hold keeps unstarted quiet and avoids a wasted fixed-step wake until the line clears", async () => {
    await ctx.switchOn({ fixedSteps: true });
    await ctx.db.update(companies).set({ holdStartsMergesWaiting: 2 }).where(eq(companies.id, ctx.companyId));
    // Two approved tickets waiting to merge meet the limit of 2.
    const approvedIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const m = await ctx.ticket({ title: `Approved ${i}`, systemState: "review", stateChangedAt: ctx.ago(5) });
      await ctx.db.insert(reviewRequests).values({ ticketId: m.id, kind: "code", round: 1, status: "approved" });
      approvedIds.push(m.id);
    }
    const blocker = await ctx.ticket({ title: "Blocker", systemState: "done", stateChangedAt: ctx.ago(30) });
    // Live BOS-3913 shape: unblocked, in Ready with wipHeldAt set by the merge-queue hold.
    const released = await ctx.ticket({ title: "Held by merge queue", stateChangedAt: ctx.ago(30), wipHeldAt: ctx.ago(25) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: released.id, blockerTicketId: blocker.id });
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, released.id))).toHaveLength(0);
    expect(await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, released.id), eq(wakes.reason, WATCHDOG_REWAKE_REASON)))).toHaveLength(0);
    // Once the merge queue drops below the limit, the watchdog wakes the assignee if it still hasn't started.
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, approvedIds[0]!));
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, released.id))).map((f) => f.rule)).toEqual(["unstarted"]);
    expect(await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, released.id), eq(wakes.reason, WATCHDOG_REWAKE_REASON)))).toHaveLength(1);
  });

  it("rule 2 (BOS-4003): company WIP limit and Next up holds keep unstarted quiet until they clear, while agent-limit keeps BOS-2875's 24h wait", async () => {
    await ctx.switchOn();
    const other = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Other Dev" })).json() as { id: string };
    // Company WIP limit of 1 filled by another agent (dev itself has 0 in progress).
    await ctx.db.insert(settings).values({ key: "wip_limits", value: { agent: 2, company: 1 } }).onConflictDoUpdate({ target: settings.key, set: { value: { agent: 2, company: 1 } } });
    const companyBusy = await ctx.ticket({ title: "Company slot", systemState: "in_progress", assigneeAgentId: other.id, stateChangedAt: ctx.ago(5), monitorAt: ctx.ago(-60) });
    const blocker = await ctx.ticket({ title: "Blocker", systemState: "done", stateChangedAt: ctx.ago(30) });
    const released = await ctx.ticket({ title: "Held by company WIP", stateChangedAt: ctx.ago(30), wipHeldAt: ctx.ago(25) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: released.id, blockerTicketId: blocker.id });
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, released.id))).toHaveLength(0);
    // Clear company WIP limit, then test Next up (dev has a live run on another ticket).
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, companyBusy.id));
    const running = await ctx.ticket({ title: "Running now", systemState: "in_progress", stateChangedAt: ctx.ago(5) });
    const [liveRun] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: running.id, purpose: "work", startedAt: ctx.ago(2) }).returning();
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, released.id))).toHaveLength(0);
    // End the live run and fill dev's own agent limit (2): BOS-2875 still flags after 24 h (not skipped forever).
    await ctx.db.update(runs).set({ endedAt: ctx.now(), outcome: "end_turn" }).where(eq(runs.id, liveRun!.id));
    await ctx.db.update(settings).set({ value: { agent: 2, company: null } }).where(eq(settings.key, "wip_limits"));
    const second = await ctx.ticket({ title: "Second WIP", systemState: "in_progress", stateChangedAt: ctx.ago(5), monitorAt: ctx.ago(-60) });
    await ctx.db.update(tickets).set({ monitorAt: ctx.ago(-60) }).where(eq(tickets.id, running.id));
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, released.id))).toHaveLength(0);
    // Advance 24 h: BOS-2875 agent-limit hold flags unstarted with queuedBehind.
    ctx.advance(24 * 60);
    await ctx.db.update(tickets).set({ monitorAt: ctx.ago(-60) }).where(eq(tickets.id, running.id));
    await ctx.db.update(tickets).set({ monitorAt: ctx.ago(-60) }).where(eq(tickets.id, second.id));
    await ctx.watchdog.run();
    const flags = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, released.id));
    expect(flags.map((f) => f.rule)).toEqual(["unstarted"]);
  });
});
