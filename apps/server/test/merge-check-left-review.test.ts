// BOS-1757: a merge check whose ticket left review (sent back, GitHub bounce, cancelled) is stopped on its machine and its
// slot goes to the next check at once; a ticket still in review keeps its check.
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue } from "../src/services/check-queue.js";
import { checkDispatcher } from "../src/services/check-dispatcher.js";
import { lineEvent, recordCancelled, type MergeLineEvent } from "../src/services/merge-line.js";
import { runnerBusy, runnerChecks } from "../src/services/runner-busy.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

async function setup() {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  await db.insert(settings).values([{ key: CHECK_QUEUE_MODE_KEY, value: "server" }, { key: "check_slots", value: 1 }]);
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [r] = await db.insert(runners).values({ companyId: co!.id, tokenHash: `h${Math.random()}` } as never).returning();
  let n = 0;
  const ticket = async (state: "review" | "in_progress" = "review") => {
    n++;
    const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T${n}`, number: n, systemState: state }).returning();
    return t!.id;
  };
  const sent: Array<{ runnerId: string; command: any }> = [];
  /** A dispatcher with nothing in memory, as after a restart. */
  const fresh = () =>
    checkDispatcher(db, {
      drainPending: async () => false,
      send: (runnerId, command) => (sent.push({ runnerId, command }), true),
      isConnected: () => true,
      can: () => true,
      wake: async () => undefined,
    });
  const d = fresh();
  const q = checkQueue(db);
  const merge = async (ticketId: string, tree: string) =>
    (await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId, kind: "merge", scope: "full", commit: `c-${tree}`, tree } as never)).job;
  return { db, d, fresh, merge, ticket, sent, runner: r! };
}

describe("merge check of a ticket that left review (BOS-1757)", () => {
  it("stops the running check, records why, and starts the next queued one in the freed slot", async () => {
    const s = await setup();
    const gone = await s.ticket("review");
    const waiting = await s.ticket("review");
    const first = await s.merge(gone, "a");
    await s.merge(waiting, "b");
    await s.d.pump();
    expect(s.sent[0]!.command.jobId).toBe(first.id);
    // GitHub sent the ticket back.
    await s.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, gone));
    s.sent.length = 0;
    await s.d.sweep();
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, first.id));
    expect(row!.state).toBe("cancelled");
    expect(row!.reason).toMatch(/left review/);
    expect(s.sent.some((m) => m.command.type === "check.cancel" && m.command.jobId === first.id)).toBe(true);
    expect(s.sent.some((m) => m.command.type !== "check.cancel" && m.command.jobId !== first.id)).toBe(true);
  });

  it("leaves the check of a ticket that is still in review alone", async () => {
    const s = await setup();
    const kept = await s.merge(await s.ticket("review"), "k");
    await s.d.pump();
    await s.d.sweep();
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, kept.id));
    expect(row!.state).toBe("running");
  });

  it("leaves a running merge check alone when a quick check of the branch head is queued", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    const running = await s.merge(t, "m");
    await s.d.pump();
    const { db } = s;
    const [tk] = await db.select().from(tickets).where(eq(tickets.id, t));
    await checkQueue(db).enqueue({ companyId: tk!.companyId, projectId: tk!.projectId, ticketId: t, kind: "quick", scope: "quick", commit: "c-head", tree: "head" } as never);
    await s.d.sweep();
    const [row] = await db.select().from(checkJobs).where(eq(checkJobs.id, running.id));
    expect(row!.state).toBe("running");
  });

  it("stops a running merge check once a newer merge check of the same ticket is queued", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    const old = await s.merge(t, "old");
    await s.d.pump();
    const { db } = s;
    await s.merge(t, "new");
    await s.d.sweep();
    const [row] = await db.select().from(checkJobs).where(eq(checkJobs.id, old.id));
    expect(row!.state).toBe("cancelled");
    expect(row!.reason).toMatch(/newer commit/);
  });

  // BOS-1816: a running quick check of a commit that is no longer the ticket's head is superseded, not failed, and frees its slot.
  it("stops a running quick check once a quick check of a newer commit of the ticket is queued", async () => {
    const s = await setup();
    const t = await s.ticket("in_progress");
    const [tk] = await s.db.select().from(tickets).where(eq(tickets.id, t));
    const quick = async (tree: string) =>
      (await checkQueue(s.db).enqueue({ companyId: tk!.companyId, projectId: tk!.projectId, ticketId: t, kind: "quick", scope: "quick", commit: `c-${tree}`, tree } as never)).job;
    const old = await quick("old");
    await s.d.pump();
    expect(s.sent[0]!.command.jobId).toBe(old.id);
    const fresh = await quick("new");
    s.sent.length = 0;
    await s.d.sweep();
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, old.id));
    expect(row!.state).toBe("cancelled");
    expect(row!.reason).toMatch(/newer commit/);
    expect(s.sent.some((m) => m.command.type === "check.cancel" && m.command.jobId === old.id)).toBe(true);
    expect(s.sent.some((m) => m.command.type !== "check.cancel" && m.command.jobId === fresh.id)).toBe(true);
  });

  it("leaves a running quick check alone when only another ticket has a newer one", async () => {
    const s = await setup();
    const a = await s.ticket("in_progress");
    const b = await s.ticket("in_progress");
    const [tk] = await s.db.select().from(tickets).where(eq(tickets.id, a));
    const quick = async (ticketId: string, tree: string) =>
      (await checkQueue(s.db).enqueue({ companyId: tk!.companyId, projectId: tk!.projectId, ticketId, kind: "quick", scope: "quick", commit: `c-${tree}`, tree } as never)).job;
    const keep = await quick(a, "a1");
    await s.d.pump();
    await quick(b, "b1");
    await s.d.sweep();
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, keep.id));
    expect(row!.state).toBe("running");
  });

  it("also drops a queued merge check of a ticket that left review", async () => {
    const s = await setup();
    await s.merge(await s.ticket("review"), "r1");
    const queued = await s.merge(await s.ticket("in_progress"), "r2");
    await s.d.pump();
    await s.d.sweep();
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, queued.id));
    expect(row!.state).toBe("cancelled");
  });

  // BOS-4110: a stopped merge leaves the ticket in review, with a merge_line "left" (to: cancelled) row. The orphan sweep
  // stops its running check, frees the slot for the next waiting check, and clears it from the runner drain.
  it("stops a running merge check whose merge attempt was cancelled even though the ticket stayed in review", async () => {
    const s = await setup();
    const cancelled = await s.ticket("review");
    const waiting = await s.ticket("review");
    const [tk] = await s.db.select({ id: tickets.id, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, cancelled));
    await lineEvent(s.db, tk!, { event: "attempt", by: "the CEO" });
    const first = await s.merge(cancelled, "c1");
    await s.merge(waiting, "c2");
    await s.d.pump();
    expect(s.sent[0]!.command.jobId).toBe(first.id);
    expect((await runnerBusy(s.db, true)).checksTotal).toBe(1);

    await recordCancelled(s.db, tk!, "the CEO (Ada)");
    // Even if an exiting landing wrote its teardown rows (the check's end, its landing turn's end) after "left", the sweep
    // still sees it left the line.
    await lineEvent(s.db, tk!, { event: "check_ended", check: "pnpm test", way: "queue", jobId: first.id, passed: null, why: "the merge attempt was stopped" });
    await lineEvent(s.db, tk!, { event: "landing_turn", action: "ended" });
    s.sent.length = 0;
    await s.d.sweep();

    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, first.id));
    expect(row!.state).toBe("cancelled");
    expect(row!.reason).toMatch(/merge attempt was stopped/);
    expect(s.sent.some((m) => m.command.type === "check.cancel" && m.command.jobId === first.id)).toBe(true);
    expect(s.sent.some((m) => m.command.type === "check.run" && m.command.jobId !== first.id)).toBe(true);
    expect((await runnerChecks(s.db, new Date())).some((c) => c.id === first.id)).toBe(false);
  });

  // BOS-1769 + BOS-4110: a ticket that went out of review and straight back with a new "attempt" row keeps its running check.
  it("leaves a running merge check alone when a new attempt followed an earlier left row (BOS-1769)", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    const [tk] = await s.db.select({ id: tickets.id, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, t));
    const t0 = new Date(Date.now() - 5_000);
    await lineEvent(s.db, tk!, { event: "attempt", by: "first" }, t0);
    await lineEvent(s.db, tk!, { event: "left", to: "in_progress" }, new Date(t0.getTime() + 1_000));
    await lineEvent(s.db, tk!, { event: "attempt", by: "retry" }, new Date(t0.getTime() + 2_000));
    const kept = await s.merge(t, "k2");
    await s.d.pump();
    await s.d.sweep();
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, kept.id));
    expect(row!.state).toBe("running");
  });

  // BOS-4110 review: Boss Man restarts while a merge check runs. The new process has no landing in memory yet, only the job
  // row and the ticket's merge-line rows, and its first sweep must keep a check whose merge goes on.
  const CHECK = "pnpm test";
  const underWay = (jobId: string): MergeLineEvent[] => [
    { event: "approved", by: "Rae" } as MergeLineEvent,
    { event: "attempt", by: "Rae" },
    { event: "check_queued", check: CHECK, way: "queue", jobId } as MergeLineEvent,
    { event: "check_started", check: CHECK, way: "queue", jobId } as MergeLineEvent,
  ];
  const left = { event: "left", to: "cancelled", by: "the CEO (Ada)" } as MergeLineEvent;
  it.each<[string, (jobId: string) => MergeLineEvent[], "running" | "cancelled"]>([
    ["a merge under way", underWay, "running"],
    ["a merge under way that waits for its landing turn", (id) => [...underWay(id), { event: "landing_turn", action: "queued" } as MergeLineEvent, { event: "hold_started", hold: "turn" } as MergeLineEvent], "running"],
    // BOS-1371: the server in charge after a restart takes over the live job and writes no "attempt" of its own.
    ["a merge stopped once, started again, then adopted after an earlier restart", (id) => [...underWay("earlier"), left, { event: "attempt", by: "Rae" }, ...underWay(id).slice(2), { event: "check_started", check: CHECK, way: "queue", jobId: id } as MergeLineEvent], "running"],
    ["a merge stopped before the restart", (id) => [...underWay(id), left, { event: "check_ended", check: CHECK, way: "queue", jobId: id, passed: null } as MergeLineEvent, { event: "landing_turn", action: "ended" } as MergeLineEvent], "cancelled"],
    ["a merge stopped just before the landing noted its check's start", (id) => [...underWay(id).slice(0, 3), left, ...underWay(id).slice(3)], "cancelled"],
  ])("a restart partway: %s", async (_what, rows, state) => {
    const s = await setup();
    const t = await s.ticket("review");
    const [tk] = await s.db.select({ id: tickets.id, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, t));
    const job = await s.merge(t, "r");
    await s.d.pump();
    const events = rows(job.id);
    const t0 = Date.now() - events.length * 1000;
    for (const [i, e] of events.entries()) await lineEvent(s.db, tk!, e, new Date(t0 + i * 1000));
    const written = await s.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, t), eq(activity.kind, "merge_line"))).orderBy(activity.at);
    expect(written.map((r) => (r.detail as { event: string }).event)).toEqual(events.map((e) => e.event));

    await s.fresh().sweep();
    const [row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, job.id));
    expect(row!.state).toBe(state);
  });
});
