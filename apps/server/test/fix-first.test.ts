// BOS-3569 rule D: on 4 Dec the fix for a broken main (BOS-3563) had its quick check queued third, behind the checks it would
// unblock: fixesMain was set only on the merge jobs of a ticket marked fixesMergeCheck. While main is red, a ticket whose branch
// changes one of main's red files, or one the CEO or owner marked, now has its quick and merge jobs marked fixesMain (first in
// line), and the CEO is told once which ticket was picked and why. Real database throughout.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { checkDispatcher } from "../src/services/check-dispatcher.js";
import { checkQueue } from "../src/services/check-queue.js";
import { checkRequestService } from "../src/services/check-request.js";
import { GATE_RERUN_MARK } from "../src/services/ci-flake.js";
import { FIX_FIRST_KIND, FIX_FIRST_WAKE, fixFirstReason, syncFixFirst } from "../src/services/fix-first.js";
import { MAIN_RED_KIND, MAIN_RERUN_MARK } from "../src/services/main-rerun.js";
import { resetTrains, trainFor } from "../src/services/merge-train.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

const RED = "apps/server/test/stuck-ledger.test.ts";

async function setup() {
  const { db } = await shared;
  await db.delete(checkJobs);
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}`, ticketPrefix: "BOS" }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev", mainState: "green" }).returning();
  const [ceo] = await db.insert(agents).values({ companyId: co!.id, name: "Chief", role: "ceo", agentKind: "claude", title: "CEO" }).returning();
  const q = checkQueue(db);
  await q.setTrain(true);
  await q.setSlots(4);
  let n = 0;
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T${++n}`, number: 100 + n, systemState: "review", diffFiles: [`apps/server/src/own-${n}.ts`], ...patch } as never).returning())[0]!;
  const job = async (ticketId: string, o: { kind: "merge" | "pre_review"; minutesAgo: number; priority?: number }) => {
    const { job } = await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId, kind: o.kind, scope: o.kind === "merge" ? "full" : "quick", commit: `c-${ticketId}-${o.kind}`, tree: `t-${ticketId}-${o.kind}`, priority: o.priority ?? 1 });
    await db.update(checkJobs).set({ queuedAt: new Date(Date.now() - o.minutesAgo * 60_000) }).where(eq(checkJobs.id, job.id));
    return job.id;
  };
  /** Main turns red on `files`, recorded the way check-queue's mainTipResult records it. */
  const redden = async (files: string[]) => {
    const at = new Date();
    await q.setMainState(p!.id, "red", "f".repeat(40), at);
    await db.insert(activity).values({ companyId: co!.id, kind: MAIN_RED_KIND, summary: "Main failed its own check", detail: { projectId: p!.id, files }, at: new Date(at.getTime() + 1) });
  };
  const green = () => q.setMainState(p!.id, "green", "a".repeat(40));
  const fixes = async (ticketId: string) => (await db.select({ kind: checkJobs.kind, f: checkJobs.fixesMain }).from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.state, "queued")))).map((r) => `${r.kind}:${r.f}`).sort();
  /** The served order of queued jobs, as the owner's merge queue screen lists it. */
  const order = async () => (await q.list(co!.id)).rows.filter((r) => r.state === "waiting").map((r) => r.ticketId);
  return { db, q, co: co!.id, project: p!.id, ceo: ceo!.id, ticket, job, redden, green, fixes, order };
}

describe("rule D: while main is red its fix goes first (BOS-3569)", () => {
  it("criterion 1: a ticket changing main's red file has its quick check served before a seated train member and an urgent quick check", async () => {
    const s = await setup();
    const head = await s.ticket();
    const member = await s.ticket();
    await s.job(head.id, { kind: "merge", minutesAgo: 60 });
    await s.job(member.id, { kind: "merge", minutesAgo: 50 });
    const tr = trainFor(s.project, 3, undefined, 20).train;
    tr.join(head.id, { priority: 1, place: 1 });
    tr.join(member.id, { priority: 1, place: 2 });
    expect(tr.seated(member.id)).toBe(true);
    expect(tr.seatedIds()).toEqual([head.id, member.id]);
    const urgent = await s.ticket({ urgent: true });
    await s.job(urgent.id, { kind: "pre_review", minutesAgo: 30, priority: 0 });
    const fix = await s.ticket({ diffFiles: ["apps/server/src/services/stuck-ledger.ts", RED] });
    await s.job(fix.id, { kind: "pre_review", minutesAgo: 1 });

    await s.redden([RED]);
    // Before the sync (main's code before this ticket): the fix's quick check waits behind the urgent one.
    expect((await s.order()).indexOf(fix.id)).toBeGreaterThan((await s.order()).indexOf(urgent.id));

    const picks = await syncFixFirst(s.db);
    expect(picks.map((p) => [p.ticketId, p.reason])).toEqual([[fix.id, { why: "touches", files: [RED] }]]);
    expect(await s.fixes(fix.id)).toEqual(["pre_review:true"]);
    const served = await s.order();
    expect(served[0]).toBe(fix.id);
    expect(served.indexOf(fix.id)).toBeLessThan(served.indexOf(urgent.id));
    // The seated members' merges come after it: the red main holds them, so they are listed after every served job.
    for (const m of [head.id, member.id]) expect(served.indexOf(fix.id)).toBeLessThan(served.indexOf(m));
    const rows = (await s.q.list(s.co)).rows.filter((r) => r.state === "waiting");
    expect(rows.find((r) => r.ticketId === fix.id)!.why).toBe("fixes main");
    // The other tickets are not marked.
    for (const t of [head.id, member.id, urgent.id]) expect((await s.fixes(t)).every((x) => x.endsWith(":false"))).toBe(true);
    // A second pass picks nobody new and records nothing more.
    expect(await syncFixFirst(s.db)).toEqual([]);
    expect(await s.db.select().from(activity).where(and(eq(activity.ticketId, fix.id), eq(activity.kind, FIX_FIRST_KIND)))).toHaveLength(1);
  });

  it("criterion 2: a ticket marked fixesMergeCheck gets fixesMain on its quick and merge jobs while main is red, and neither ticket does while main is green", async () => {
    const s = await setup();
    const marked = await s.ticket({ fixesMergeCheck: true });
    const touching = await s.ticket({ diffFiles: [RED] });
    await s.job(marked.id, { kind: "pre_review", minutesAgo: 5 });
    await s.job(marked.id, { kind: "merge", minutesAgo: 4 });
    await s.job(touching.id, { kind: "pre_review", minutesAgo: 3 });
    await s.job(touching.id, { kind: "merge", minutesAgo: 2 });

    // Green: nobody is main's fix.
    expect(await fixFirstReason(s.db, marked)).toBeNull();
    expect(await fixFirstReason(s.db, touching)).toBeNull();
    expect(await syncFixFirst(s.db)).toEqual([]);
    expect(await s.fixes(marked.id)).toEqual(["merge:false", "pre_review:false"]);
    expect(await s.fixes(touching.id)).toEqual(["merge:false", "pre_review:false"]);

    await s.redden([RED]);
    // merge-rounds asks the same question when it queues the merge job.
    expect(await fixFirstReason(s.db, marked)).toEqual({ why: "marked" });
    expect(await fixFirstReason(s.db, touching)).toEqual({ why: "touches", files: [RED] });
    const picks = await syncFixFirst(s.db);
    expect(picks.map((p) => p.ticketId).sort()).toEqual([marked.id, touching.id].sort());
    expect(await s.fixes(marked.id)).toEqual(["merge:true", "pre_review:true"]);
    expect(await s.fixes(touching.id)).toEqual(["merge:true", "pre_review:true"]);

    // Green again: the marks go, so neither keeps the top of the line.
    await s.green();
    expect(await syncFixFirst(s.db)).toEqual([]);
    expect(await s.fixes(marked.id)).toEqual(["merge:false", "pre_review:false"]);
    expect(await s.fixes(touching.id)).toEqual(["merge:false", "pre_review:false"]);
  });

  it("a red main with no file recorded picks only a marked ticket; an unmarked one is left alone", async () => {
    const s = await setup();
    const plain = await s.ticket({ diffFiles: [RED] });
    await s.job(plain.id, { kind: "pre_review", minutesAgo: 1 });
    await s.redden([]);
    expect(await syncFixFirst(s.db)).toEqual([]);
    expect(await s.fixes(plain.id)).toEqual(["pre_review:false"]);
  });

  it("criterion 3: the CEO is woken once, with a note naming the picked ticket and the reason", async () => {
    const s = await setup();
    const fix = await s.ticket({ title: "Fix the stuck-ledger date", diffFiles: [RED] });
    const marked = await s.ticket({ title: "Gate repair", fixesMergeCheck: true });
    await s.job(fix.id, { kind: "pre_review", minutesAgo: 2 });
    await s.job(marked.id, { kind: "pre_review", minutesAgo: 1 });
    await s.redden([RED]);
    const woken: Array<{ agentId: string; ticketId: string; reason: string; note: string }> = [];
    // No runner is connected: the pump only marks and tells, then finds no machine to start anything on.
    const d = checkDispatcher(s.db, {
      send: () => false,
      isConnected: () => false,
      can: () => false,
      wake: async (agentId, w) => (woken.push({ agentId, ...w }), { id: `wake-${woken.length}` }),
    });
    await d.pump();
    await d.pump();
    expect(woken).toHaveLength(2);
    expect(woken.every((w) => w.agentId === s.ceo && w.reason === FIX_FIRST_WAKE)).toBe(true);
    const byTicket = new Map(woken.map((w) => [w.ticketId, w.note]));
    expect(byTicket.get(fix.id)).toContain('BOS-101 "Fix the stuck-ledger date"');
    expect(byTicket.get(fix.id)).toContain(`its branch changes ${RED}, which main fails on`);
    expect(byTicket.get(marked.id)).toContain('BOS-102 "Gate repair"');
    expect(byTicket.get(marked.id)).toContain("the CEO or owner marked it as fixing the merge check");
  });

  // BOS-3955 item: the order at more than one slot count. The fix is queued last, behind an urgent quick check, older ordinary
  // ones and a merge check; whatever the free slots, it is the first job started, and the red main still holds the other merge.
  it.each([1, 3, 5])("at %i slot(s) the fix's quick check starts first and the other merge check stays held", async (n) => {
    const s = await setup();
    await s.q.setSlots(n);
    const merging = await s.ticket();
    await s.job(merging.id, { kind: "merge", minutesAgo: 90 });
    const urgent = await s.ticket({ urgent: true });
    await s.job(urgent.id, { kind: "pre_review", minutesAgo: 30, priority: 0 });
    for (let i = 0; i < n + 1; i++) await s.job((await s.ticket()).id, { kind: "pre_review", minutesAgo: 20 - i });
    const fix = await s.ticket({ diffFiles: [RED] });
    await s.job(fix.id, { kind: "pre_review", minutesAgo: 1 });
    await s.redden([RED]);
    await syncFixFirst(s.db);

    const claimed = await s.q.claimNext(null, new Date(), s.co);
    expect(claimed.length).toBe(n);
    expect(claimed[0]!.ticketId).toBe(fix.id);
    if (n > 1) expect(claimed.map((j) => j.ticketId)).toContain(urgent.id);
    expect(claimed.some((j) => j.ticketId === merging.id)).toBe(false);
  });

  // BOS-3955 item: a server restart partway through the wait. The marks are on the queued rows and the one-notice-per-spell
  // record is in activity, so a fresh dispatcher and queue keep both and don't tell the CEO again.
  it("a restart partway through keeps the marks and doesn't tell the CEO twice", async () => {
    const s = await setup();
    const fix = await s.ticket({ diffFiles: [RED] });
    await s.job(fix.id, { kind: "pre_review", minutesAgo: 1 });
    await s.job(fix.id, { kind: "merge", minutesAgo: 1 });
    await s.redden([RED]);
    const woken: string[] = [];
    const deps = { send: () => false, isConnected: () => false, can: () => false, wake: async (_a: string, w: { ticketId?: string | null }) => (woken.push(w.ticketId!), { id: `w${woken.length}` }) };
    await checkDispatcher(s.db, deps).pump();
    expect(woken).toEqual([fix.id]);
    expect(await s.fixes(fix.id)).toEqual(["merge:true", "pre_review:true"]);

    // Restart: the in-memory train is gone, and a new queue and dispatcher are built over the same database.
    resetTrains();
    const after = checkDispatcher(s.db, deps);
    await after.pump();
    await after.pump();
    expect(woken).toEqual([fix.id]);
    expect(await s.fixes(fix.id)).toEqual(["merge:true", "pre_review:true"]);
    expect((await checkQueue(s.db).list(s.co)).rows.filter((r) => r.state === "waiting").map((r) => r.ticketId)[0]).toBe(fix.id);
  });

  // The notice goes before the record: a wake that fails (or a restart between the two) leaves the pick unrecorded, so the next
  // pump tells the CEO then, rather than the notice being lost.
  it("a failed CEO notice is not recorded, and the next pump after a restart tells the CEO", async () => {
    const s = await setup();
    const fix = await s.ticket({ diffFiles: [RED] });
    await s.job(fix.id, { kind: "pre_review", minutesAgo: 1 });
    await s.redden([RED]);
    const logs: string[] = [];
    const base = { send: () => false, isConnected: () => false, can: () => false, log: (m: string) => logs.push(m) };
    await checkDispatcher(s.db, { ...base, wake: async () => { throw new Error("wake store down"); } }).pump();
    // Marked (it still goes first), but not recorded as told.
    expect(await s.fixes(fix.id)).toEqual(["pre_review:true"]);
    expect(await s.db.select().from(activity).where(and(eq(activity.ticketId, fix.id), eq(activity.kind, FIX_FIRST_KIND)))).toHaveLength(0);
    expect(logs.some((l) => l.includes("wake store down"))).toBe(true);

    const woken: string[] = [];
    const after = checkDispatcher(s.db, { ...base, wake: async (_a, w) => (woken.push(w.ticketId!), { id: "w1" }) });
    await after.pump();
    await after.pump();
    expect(woken).toEqual([fix.id]);
    expect(await s.db.select().from(activity).where(and(eq(activity.ticketId, fix.id), eq(activity.kind, FIX_FIRST_KIND)))).toHaveLength(1);
  });

  it("a main re-run or a gate re-run of the fixing ticket is never marked", async () => {
    const s = await setup();
    const fix = await s.ticket({ diffFiles: [RED] });
    const rerun = (await s.q.enqueue({ companyId: s.co, projectId: s.project, ticketId: fix.id, kind: "pre_review", scope: "quick", commit: "main-tip", tree: "main-tree", priority: 1, command: `${MAIN_RERUN_MARK}\n# files: ${RED}` })).job.id;
    const gate = (await s.q.enqueue({ companyId: s.co, projectId: s.project, ticketId: fix.id, kind: "merge", scope: "full", commit: "merge-copy", tree: "merge-tree", priority: 1, command: `${GATE_RERUN_MARK}\nrun ${RED}` })).job.id;
    await s.redden([RED]);
    expect(await syncFixFirst(s.db)).toEqual([]);
    const rows = await s.db.select({ id: checkJobs.id, f: checkJobs.fixesMain }).from(checkJobs).where(inArray(checkJobs.id, [rerun, gate]));
    expect(rows.map((r) => r.f)).toEqual([false, false]);
  });
});

// BOS-4326, 16 Dec: main's GitHub CI failed on a test the gate's quick check of main never ran (an expired date in the run-wakes
// test), so projects.mainState stayed green, the watcher's "Main's CI is failing" ticket (BOS-4303) was never main's fix, and it
// was restacked behind tickets failing on the test it fixed. An open main-CI failure now counts as red for this ordering only.
describe("main red on GitHub only: the watcher's ticket is main's fix (BOS-4326)", () => {
  const RUN = "https://github.com/example/repo/actions/runs/49820906272";
  const failing = async (s: Awaited<ReturnType<typeof setup>>, ticketId: string) =>
    s.db.insert(settings).values({ key: `main_ci:${s.project}`, value: { status: { state: "failing", detail: "", at: "" }, seen: {}, open: { "CI / check / Run tests": { ticketId, workflow: "CI", runs: [RUN], job: "check", step: "Run tests", named: ["test/run-wakes.test.ts"], scope: ["apps/server/"] } } } });
  const cleared = (s: Awaited<ReturnType<typeof setup>>) => s.db.update(settings).set({ value: { status: { state: "green", detail: "", at: "" }, seen: {}, open: {} } }).where(eq(settings.key, `main_ci:${s.project}`));

  it("the gate sees main green, GitHub's run failed: the failure's ticket and a marked one go first; the gate's red stays green and holds no merge", async () => {
    const s = await setup();
    const other = await s.ticket();
    await s.job(other.id, { kind: "merge", minutesAgo: 60 });
    const urgent = await s.ticket({ urgent: true });
    await s.job(urgent.id, { kind: "pre_review", minutesAgo: 30, priority: 0 });
    const ciTicket = await s.ticket({ title: "Main's CI is failing: CI / check / Run tests" });
    await s.job(ciTicket.id, { kind: "pre_review", minutesAgo: 2 });
    await s.job(ciTicket.id, { kind: "merge", minutesAgo: 1 });
    const marked = await s.ticket({ fixesMergeCheck: true });
    await s.job(marked.id, { kind: "pre_review", minutesAgo: 1 });

    // Criterion 3: no failure recorded and the gate green: nobody is main's fix and the order is the old one, unchanged.
    expect(await fixFirstReason(s.db, ciTicket)).toBeNull();
    expect(await fixFirstReason(s.db, marked)).toBeNull();
    const before = await s.order();
    expect(await syncFixFirst(s.db)).toEqual([]);
    expect(await s.order()).toEqual(before);
    expect(before[0]).not.toBe(ciTicket.id);
    expect((await s.q.status(s.co)).main).toEqual([expect.objectContaining({ state: "green", gate: "green", github: [] })]);

    await failing(s, ciTicket.id);
    // Criterion 4: server_status checks.main says red, with the GitHub run and its ticket; the gate's own record stays green.
    expect((await s.q.status(s.co)).main).toEqual([expect.objectContaining({ state: "red", gate: "green", github: [{ ticketId: ciTicket.id, workflow: "CI", job: "check", step: "Run tests", runs: [RUN] }] })]);
    // merge-rounds asks the same question when it queues the merge job. Before BOS-4326 both were null: the gate saw main green.
    expect(await fixFirstReason(s.db, ciTicket)).toEqual({ why: "ci_ticket", runs: [RUN] });
    expect(await fixFirstReason(s.db, marked)).toEqual({ why: "marked" });
    expect(await fixFirstReason(s.db, other)).toBeNull();
    const picks = await syncFixFirst(s.db);
    expect(picks.map((p) => p.ticketId).sort()).toEqual([ciTicket.id, marked.id].sort());
    expect(await s.fixes(ciTicket.id)).toEqual(["merge:true", "pre_review:true"]);
    expect(await s.fixes(other.id)).toEqual(["merge:false"]);
    expect((await s.order())[0]).toBe(ciTicket.id);
    // Ordering only: the gate's own red is untouched, and the other merge is still served (not held as by a gate red).
    const [p] = await s.db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, s.project));
    expect(p!.s).toBe("green");
    expect((await s.q.list(s.co)).rows.find((r) => r.ticketId === other.id)?.heldByMain).toBeFalsy();
    // Told once per spell.
    expect(await syncFixFirst(s.db)).toEqual([]);

    // GitHub green again (the watcher drops the failure): the marks go.
    await cleared(s);
    expect((await s.q.status(s.co)).main).toEqual([expect.objectContaining({ state: "green", github: [] })]);
    expect(await syncFixFirst(s.db)).toEqual([]);
    expect(await s.fixes(ciTicket.id)).toEqual(["merge:false", "pre_review:false"]);
    expect(await s.fixes(marked.id)).toEqual(["pre_review:false"]);
  });

  it("the CEO's notice names the watcher's ticket and the failed run", async () => {
    const s = await setup();
    const ciTicket = await s.ticket({ title: "Main's CI is failing: CI / check / Run tests" });
    await s.job(ciTicket.id, { kind: "pre_review", minutesAgo: 1 });
    await failing(s, ciTicket.id);
    const woken: Array<{ ticketId: string; note: string }> = [];
    const d = checkDispatcher(s.db, { send: () => false, isConnected: () => false, can: () => false, wake: async (_a, w) => (woken.push({ ticketId: w.ticketId!, note: w.note }), { id: "w1" }) });
    await d.pump();
    await d.pump();
    expect(woken.map((w) => w.ticketId)).toEqual([ciTicket.id]);
    expect(woken[0]!.note).toContain(`it is the ticket Boss Man opened for main's failing GitHub CI (${RUN})`);
  });

  // BOS-3955 item: the order at 1, 3 and 5 slots. The watcher's ticket is queued last, behind an older merge, an urgent quick
  // check and ordinary ones; whatever the free slots, it is the first job started, and (unlike the gate's red, above) the GitHub
  // red holds no other merge: the older merge check starts in the same claim once there is a second slot.
  it.each([1, 3, 5])("main red on GitHub only, at %i slot(s): the watcher's ticket starts first and the other merge check is not held", async (n) => {
    const s = await setup();
    await s.q.setSlots(n);
    const merging = await s.ticket();
    await s.job(merging.id, { kind: "merge", minutesAgo: 90 });
    const urgent = await s.ticket({ urgent: true });
    await s.job(urgent.id, { kind: "pre_review", minutesAgo: 30, priority: 0 });
    for (let i = 0; i < n + 1; i++) await s.job((await s.ticket()).id, { kind: "pre_review", minutesAgo: 20 - i });
    const ciTicket = await s.ticket();
    await s.job(ciTicket.id, { kind: "merge", minutesAgo: 1 });
    await failing(s, ciTicket.id);
    await syncFixFirst(s.db);

    const claimed = await s.q.claimNext(null, new Date(), s.co);
    expect(claimed.length).toBe(n);
    expect(claimed[0]!.ticketId).toBe(ciTicket.id);
    if (n > 1) expect(claimed.map((j) => j.ticketId)).toContain(merging.id);
  });

  // BOS-3955 item: a server restart between the first sync and the second. A GitHub-only red has no start time; its spell key is
  // the set of open failure tickets (`github:<ids>`), kept in activity, and the marks are on the queued rows, so a fresh
  // dispatcher over the same database keeps both and doesn't tell the CEO again.
  it("main red on GitHub only: a restart between syncs keeps the marks and doesn't tell the CEO twice", async () => {
    const s = await setup();
    const ciTicket = await s.ticket();
    await s.job(ciTicket.id, { kind: "pre_review", minutesAgo: 2 });
    await s.job(ciTicket.id, { kind: "merge", minutesAgo: 1 });
    await failing(s, ciTicket.id);
    const woken: string[] = [];
    const deps = { send: () => false, isConnected: () => false, can: () => false, wake: async (_a: string, w: { ticketId?: string | null }) => (woken.push(w.ticketId!), { id: `w${woken.length}` }) };
    await checkDispatcher(s.db, deps).pump();
    expect(woken).toEqual([ciTicket.id]);
    expect(await s.fixes(ciTicket.id)).toEqual(["merge:true", "pre_review:true"]);

    // Restart: the in-memory train is gone, and a new queue and dispatcher are built over the same database.
    resetTrains();
    const after = checkDispatcher(s.db, deps);
    await after.pump();
    await after.pump();
    expect(woken).toEqual([ciTicket.id]);
    expect(await s.fixes(ciTicket.id)).toEqual(["merge:true", "pre_review:true"]);
    expect((await checkQueue(s.db).list(s.co)).rows.filter((r) => r.state === "waiting").map((r) => r.ticketId)[0]).toBe(ciTicket.id);
  });

  it("while the gate sees main red, only the gate's rule picks the fix", async () => {
    const s = await setup();
    const ciTicket = await s.ticket();
    await s.job(ciTicket.id, { kind: "pre_review", minutesAgo: 1 });
    await failing(s, ciTicket.id);
    await s.redden([RED]);
    expect(await fixFirstReason(s.db, ciTicket)).toBeNull();
    expect(await syncFixFirst(s.db)).toEqual([]);
  });
});

// Dougal's review: the real pre-review paths. A fresh fix ticket (no files recorded yet) is marked as its quick check is queued,
// by request_check while In progress and by the move to review's hold, with no pump in between.
describe("rule D at enqueue: check-request records the branch's files first (BOS-3569)", () => {
  const diff = (files: string[]): WorkspaceDiff => ({ baseCommit: "b", head: `h-${Math.random()}`, tree: `t-${Math.random()}`, commits: [{ sha: "h", subject: "fix" }], files: files.map((path) => ({ path, added: 1, removed: 0 })), diff: "", truncated: false });

  for (const path of ["request", "holdForReview"] as const) {
    it(`${path}: a fresh ticket changing main's red file gets fixesMain on its quick job at once`, async () => {
      const s = await setup();
      await s.db.insert(runners).values({ companyId: s.co, name: "r", tokenHash: `h${Math.random()}` } as never);
      const [dev] = await s.db.insert(agents).values({ companyId: s.co, name: "Dev", role: "worker", agentKind: "claude" } as never).returning();
      const fix = await s.ticket({ systemState: "in_progress", assigneeAgentId: dev!.id, diffFiles: [] });
      const other = await s.ticket({ systemState: "in_progress", assigneeAgentId: dev!.id, diffFiles: [] });
      await s.redden([RED]);
      const svc = (files: string[]) => checkRequestService(s.db, { diff: async () => diff(files) });
      const ask = (t: string, files: string[]) =>
        path === "request" ? svc(files).request({ companyId: s.co, agentId: dev!.id, ticketId: t }) : svc(files).holdForReview({ companyId: s.co, agentId: dev!.id, ticketId: t });
      await ask(other.id, ["apps/server/src/other.ts"]);
      await ask(fix.id, ["apps/server/src/services/stuck-ledger.ts", RED]);

      expect(await s.fixes(fix.id)).toEqual(["pre_review:true"]);
      expect(await s.fixes(other.id)).toEqual(["pre_review:false"]);
      const [row] = await s.db.select({ files: tickets.diffFiles }).from(tickets).where(eq(tickets.id, fix.id));
      expect(row!.files).toEqual(["apps/server/src/services/stuck-ledger.ts", RED]);
      // Ahead of the job queued before it, with no pump run.
      expect((await s.order())[0]).toBe(fix.id);
    });
  }
});
