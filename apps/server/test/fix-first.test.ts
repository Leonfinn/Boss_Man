// BOS-3569 rule D: on 4 Dec the fix for a broken main (BOS-3563) had its quick check queued third, behind the checks it would
// unblock: fixesMain was set only on the merge jobs of a ticket marked fixesMergeCheck. While main is red, a ticket whose branch
// changes one of main's red files, or one the CEO or owner marked, now has its quick and merge jobs marked fixesMain (first in
// line), and the CEO is told once which ticket was picked and why. Real database throughout.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, companies, projects, tickets } from "../src/db/schema.js";
import { checkDispatcher } from "../src/services/check-dispatcher.js";
import { checkQueue } from "../src/services/check-queue.js";
import { FIX_FIRST_KIND, FIX_FIRST_WAKE, fixFirstReason, syncFixFirst } from "../src/services/fix-first.js";
import { MAIN_RED_KIND } from "../src/services/main-rerun.js";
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
});
