import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { checkJobs, checkWorkers, companies, projects, settings, tickets } from "../src/db/schema.js";
import { CHECK_SLOTS_KEY, checkQueue } from "../src/services/check-queue.js";
import { DEPLOY_WAIT_KEY, SOFT_HOLD_MAX_MS } from "../src/services/deploy-wait-hold.js";
import { serverWaitChecks } from "../src/services/runner-busy.js";
import { WAIT_RULES, ruleProblems } from "../src/services/update-waits.js";
import { FULL_LOG_MAX } from "@boss-man/shared";
const OTHER_RUNNER = "00000000-0000-4000-8000-000000000001";

// One database for the whole file (each test uses its own company); the queue is global, so tests clear it first.
const shared = openPglite();
afterAll(async () => (await shared).close());

async function setup() {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const close = async () => {};
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  let n = 0;
  const ticket = async () => {
    n++;
    const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T${n}`, number: n }).returning();
    return t!.id;
  };
  const q = checkQueue(db);
  const req = async (over: Partial<Parameters<typeof q.enqueue>[0]> & { tree: string }) =>
    q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId: over.ticketId ?? (await ticket()), kind: "merge", commit: `c-${over.tree}`, ...over });
  return { db, close, q, req, ticket, companyId: co!.id, projectId: p!.id };
}
const T = (n: number) => new Date(Date.UTC(2026, 10, 4, 12, n));

describe("check queue", () => {
  it("gives out no slot while a server update waits for a quiet machine (BOS-420); queued jobs wait, they don't fail", async () => {
    const s = await setup();
    const m1 = (await s.req({ tree: "held" })).job;
    await s.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "window", approvedAt: T(0).toISOString() } });
    expect(await s.q.claimNext(null, T(1))).toEqual([]);
    const [still] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, m1.id));
    expect(still!.state).toBe("queued");
    await s.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    expect((await s.q.claimNext(null, T(2)))[0]!.id).toBe(m1.id);
  });

  it("BOS-1748: during the hold a check worker still takes a quick check behind many merges; merges and the company runner wait", async () => {
    const s = await setup();
    const [w] = await s.db.insert(checkWorkers).values({ name: "box", tokenHash: `h-${Math.random()}`, companyIds: [s.companyId] }).returning();
    const merges = [] as string[];
    for (let i = 0; i < 5; i++) merges.push((await s.req({ tree: `m${i}` })).job.id);
    const quick = (await s.req({ tree: "q", kind: "pre_review", scope: "quick" })).job;
    const full = (await s.req({ tree: "f", kind: "pre_review", scope: "full" })).job;
    await s.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: T(0).toISOString() } });
    // The company runner takes nothing, as before.
    expect(await s.q.claimNext(null, T(1))).toEqual([]);
    // The worker (2 free slots) takes the quick check only: not the merges, not the full check.
    const got = await s.q.claimOn({ workerId: w!.id }, 2, T(1), s.companyId);
    expect(got.map((j) => j.id)).toEqual([quick.id]);
    expect(got[0]!.workerId).toBe(w!.id);
    const [stillFull] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, full.id));
    expect(stillFull!.state).toBe("queued");
    // Once the hold lifts, the worker takes the rest as usual.
    await s.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    expect((await s.q.claimOn({ workerId: w!.id }, 2, T(2), s.companyId)).length).toBe(1);
    await s.close();
  });

  it("BOS-3654: in the update's standby window the company runner runs one quick check at a time; merges and full checks stay parked", async () => {
    const s = await setup();
    const merge = (await s.req({ tree: "m" })).job;
    const full = (await s.req({ tree: "f", kind: "pre_review", scope: "full" })).job;
    const q1 = (await s.req({ tree: "q1", kind: "pre_review", scope: "quick" })).job;
    const q2 = (await s.req({ tree: "q2", kind: "pre_review", scope: "quick" })).job;
    const state = async (id: string) => (await s.db.select().from(checkJobs).where(eq(checkJobs.id, id)))[0]!.state;
    // Waiting for a quiet machine and building: the company runner starts nothing, so a running check never stretches the wait.
    for (const phase of ["waiting", "sent", "handover"]) {
      await s.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
      await s.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase, approvedAt: T(0).toISOString() } });
      expect(await s.q.claimOn(null, 3, T(1), s.companyId), phase).toEqual([]);
    }
    expect(await serverWaitChecks(s.db)).toBe(0);
    // Live, in its standby window: three free slots, one quick check starts, the oldest first.
    await s.db.update(settings).set({ value: { phase: "window", approvedAt: T(0).toISOString() } }).where(eq(settings.key, DEPLOY_WAIT_KEY));
    const first = await s.q.claimOn(null, 3, T(2), s.companyId);
    expect(first.map((j) => j.id)).toEqual([q1.id]);
    // While it runs, the next quick check waits, and the pause says why.
    const busy = await s.q.claimOnWhy(null, 3, T(3), s.companyId);
    expect(busy.jobs).toEqual([]);
    expect(busy.declined).toMatchObject({ jobId: q2.id, code: "update_hold", expected: true });
    await s.q.complete(q1.id, { commit: q1.commit, exitCode: 0, logTail: "ok", runnerId: null });
    expect((await s.q.claimOn(null, 3, T(4), s.companyId)).map((j) => j.id)).toEqual([q2.id]);
    expect([await state(merge.id), await state(full.id)]).toEqual(["queued", "queued"]);
    // The window's wait counts no check, so a running quick check never delays the update's end.
    expect(WAIT_RULES["server-window"].waitsFor).toEqual([]);
    expect(ruleProblems("server-window")).toEqual([]);
    // Hold lifted: the merge and the full check start as usual.
    await s.q.complete(q2.id, { commit: q2.commit, exitCode: 0, logTail: "ok", runnerId: null });
    await s.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    expect((await s.q.claimOn(null, 3, T(5), s.companyId)).map((j) => j.id).sort()).toEqual([merge.id, full.id].sort());
  });

  it("BOS-3654: a hold past its 3-hour cap parks nothing, whatever its phase", async () => {
    const s = await setup();
    const merge = (await s.req({ tree: "m" })).job;
    await s.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: T(0).toISOString() } });
    expect(await s.q.claimOn(null, 3, T(1), s.companyId)).toEqual([]);
    const past = new Date(T(0).getTime() + SOFT_HOLD_MAX_MS + 60_000);
    expect((await s.q.claimOn(null, 3, past, s.companyId)).map((j) => j.id)).toEqual([merge.id]);
  });

  it("serves merge jobs first, then fixes of main, urgent, oldest; one slot by default", async () => {
    const s = await setup();
    const pre = (await s.req({ tree: "a", kind: "pre_review", scope: "quick" })).job;
    const m1 = (await s.req({ tree: "b" })).job;
    const m2 = (await s.req({ tree: "c" })).job;
    // BOS-1384: urgency is read from the ticket when the queue serves, not from the priority stored at enqueue.
    const urgentTicket = await s.ticket();
    await (await shared).db.update(tickets).set({ urgent: true }).where(eq(tickets.id, urgentTicket));
    const urgent = (await s.req({ tree: "d", ticketId: urgentTicket })).job;
    const first = await s.q.claimNext(null);
    expect(first.map((j) => j.id)).toEqual([urgent.id]);
    expect(await s.q.claimNext(null)).toEqual([]); // the one slot is taken
    await s.q.complete(urgent.id, { commit: urgent.commit, exitCode: 0, logTail: "ok", runnerId: null });
    expect((await s.q.claimNext(null))[0]!.id).toBe(m1.id);
    await s.q.complete(m1.id, { commit: m1.commit, exitCode: 0, logTail: "", runnerId: null });
    expect((await s.q.claimNext(null))[0]!.id).toBe(m2.id);
    await s.q.complete(m2.id, { commit: m2.commit, exitCode: 1, logTail: "boom", runnerId: null });
    expect((await s.q.claimNext(null))[0]!.id).toBe(pre.id);
    await s.close();
  });

  it("slots is a setting", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: 2 });
    await s.req({ tree: "a", kind: "pre_review", scope: "quick" });
    await s.req({ tree: "b", kind: "pre_review", scope: "quick" });
    await s.req({ tree: "c", kind: "pre_review", scope: "quick" });
    expect(await s.q.claimNext(null)).toHaveLength(2);
    await s.close();
  });

  it("with 3 slots, merge checks leave the last slot to a waiting quick check (BOS-1264), and keep it open when none waits (BOS-4581)", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: 3 });
    const merges = [await s.req({ tree: "m1" }), await s.req({ tree: "m2" }), await s.req({ tree: "m3" })].map((r) => r.job);
    const quick = (await s.req({ tree: "q1", kind: "pre_review", scope: "quick" })).job;
    // Two merges start, then the quick check takes the third slot ahead of the third merge.
    expect((await s.q.claimNext(null)).map((j) => j.id)).toEqual([merges[0]!.id, merges[1]!.id, quick.id]);
    await s.q.complete(quick.id, { commit: quick.commit, exitCode: 0, logTail: "", runnerId: null });
    // No quick check waits any more: the last slot stays open for an incoming quick check, so the third merge cannot take it.
    expect(await s.q.claimNext(null)).toEqual([]);
    const q2 = (await s.req({ tree: "q2", kind: "pre_review", scope: "quick" })).job;
    expect((await s.q.claimNext(null)).map((j) => j.id)).toEqual([q2.id]);
    await s.close();
  });

  it("BOS-4581: with 2 or more slots, stacked full merge checks leave one slot open with no quick check waiting, even right after a post-deploy hold lifts", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: 5 });
    // During a deploy/update hold idle slots are not spare capacity for the merge train.
    await s.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: T(0).toISOString() } });
    expect(await s.q.spareSlots(s.companyId, 5, T(1))).toBe(0);
    expect(await s.q.claimNext(null, T(1))).toEqual([]);
    await s.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    // With 2+ slots the kept quick-check slot is not spare capacity for another merge (BOS-4202).
    expect(await s.q.spareSlots(s.companyId, 5, T(1))).toBe(4);
    const merges = [] as string[];
    for (let i = 0; i < 5; i++) merges.push((await s.req({ tree: `m${i}` })).job.id);
    // Right after the hold lifts and with no quick check waiting, four full merge checks start and the fifth waits:
    // one slot is left free for an incoming quick check.
    expect((await s.q.claimNext(null, T(2))).map((j) => j.id)).toEqual(merges.slice(0, 4));
    expect(await s.q.spareSlots(s.companyId, 5, T(2))).toBe(0);
    const [left] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, merges[4]!));
    expect(left!.state).toBe("queued");
    const quick = (await s.req({ tree: "q1", kind: "pre_review", scope: "quick" })).job;
    expect((await s.q.claimNext(null, T(3))).map((j) => j.id)).toEqual([quick.id]);
    await s.close();
  });

  it("BOS-4581 (Rex): spareSlots does not count the kept quick-check slot: 5 slots with 4 merge checks running and nothing queued is 0 spare", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: 5 });
    const merges = [] as string[];
    for (let i = 0; i < 4; i++) merges.push((await s.req({ tree: `m${i}` })).job.id);
    expect((await s.q.claimNext(null, T(1))).map((j) => j.id)).toEqual(merges);
    expect(await s.q.spareSlots(s.companyId, 5, T(1))).toBe(0);
    await s.close();
  });

  it("BOS-4581: a fixesMain merge may still take the last slot with no quick check waiting", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: 2 });
    const fix1 = (await s.req({ tree: "f1", fixesMain: true })).job;
    const fix2 = (await s.req({ tree: "f2", fixesMain: true })).job;
    expect((await s.q.claimNext(null)).map((j) => j.id)).toEqual([fix1.id, fix2.id]);
    await s.close();
  });

  it("BOS-4581: a single-slot setup still admits and runs merge checks without deadlocking", async () => {
    const s = await setup();
    const m1 = (await s.req({ tree: "m1" })).job;
    const m2 = (await s.req({ tree: "m2" })).job;
    expect((await s.q.claimNext(null)).map((j) => j.id)).toEqual([m1.id]);
    await s.q.complete(m1.id, { commit: m1.commit, exitCode: 0, logTail: "", runnerId: null });
    expect((await s.q.claimNext(null)).map((j) => j.id)).toEqual([m2.id]);
    await s.q.complete(m2.id, { commit: m2.commit, exitCode: 0, logTail: "", runnerId: null });
    expect(await s.q.claimNext(null)).toEqual([]);
    await s.close();
  });

  it("a full-scope pre-review check counts as long and cannot sit in the quick reserve (DR-056)", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: 3 });
    const m1 = (await s.req({ tree: "m1" })).job;
    const m2 = (await s.req({ tree: "m2" })).job;
    const fullPre = (await s.req({ tree: "f1", kind: "pre_review", scope: "full" })).job;
    const quick = (await s.req({ tree: "q1", kind: "pre_review", scope: "quick" })).job;
    // Two long jobs run; the full pre-review is held and the quick check gets the reserved slot.
    expect((await s.q.claimNext(null)).map((j) => j.id)).toEqual([m1.id, m2.id, quick.id]);
    expect(fullPre.id).not.toBe(quick.id);
    await s.close();
  });

  // BOS-3932 replaced DR-056's "an aged quick check is served in queue-time order with the merges": every queued merge starts
  // before any queued pre-review check, however old; the slots−1 reserve still gives a waiting quick check the last slot.
  it("a queued merge starts before an older quick check, and a quick check still gets the last slot (BOS-3932)", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: 3 });
    const m1 = (await s.req({ tree: "m1" })).job; // oldest
    const q1 = (await s.req({ tree: "q1", kind: "pre_review", scope: "quick" })).job;
    const m2 = (await s.req({ tree: "m2" })).job; // queued after q1
    const q2 = (await s.req({ tree: "q2", kind: "pre_review", scope: "quick" })).job;
    const later = new Date(Date.now() + 11 * 60_000);
    // All quick checks are 11 minutes old, yet the order is m1, m2, q1, q2: the merges take two slots, the quick check the last.
    expect((await s.q.claimNext(null, later)).map((j) => j.id)).toEqual([m1.id, m2.id, q1.id]);
    expect(q2.id).toBeTruthy();
    // Young quick checks (not yet 10 minutes) stay behind the merges.
    const s2 = await setup();
    await s2.db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: 3 });
    await s2.req({ tree: "x1" }); // a merge already queued
    const fresh = (await s2.req({ tree: "x2", kind: "pre_review", scope: "quick" })).job;
    const order = (await s2.q.claimNext(null)).map((j) => j.id);
    expect(order[order.length - 1]).toBe(fresh.id);
    expect(m2.id).toBeTruthy();
    await s2.close();
    await s.close();
  });

  it("a merge that fixes main is never held by the quick-check reserve", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: 2 });
    const fix1 = (await s.req({ tree: "f1", fixesMain: true })).job;
    const fix2 = (await s.req({ tree: "f2", fixesMain: true })).job;
    await s.req({ tree: "q", kind: "pre_review", scope: "quick" });
    expect((await s.q.claimNext(null)).map((j) => j.id)).toEqual([fix1.id, fix2.id]);
    await s.close();
  });

  it("a pass of one command never stands in for another on the same tree", async () => {
    const s = await setup();
    const quick = (await s.req({ tree: "c1", kind: "pre_review", scope: "full", command: "scripts/check-quick.sh" })).job;
    await s.q.claimNext(null);
    await s.q.complete(quick.id, { commit: quick.commit, exitCode: 0, logTail: "", runnerId: null });
    const first = await s.req({ tree: "c1", command: "pnpm verify" });
    expect(first.reused).toBeNull();
    await s.q.claimNext(null);
    await s.q.complete(first.job.id, { commit: first.job.commit, exitCode: 0, logTail: "", runnerId: null });
    expect((await s.req({ tree: "c1", command: "pnpm verify" })).reused).toBe("passed");
    expect((await s.req({ tree: "c1", command: "pnpm deep" })).reused).toBeNull();
    await s.close();
  });
  it("reuses a pass on the same tree, wider scope satisfying narrower, never the reverse", async () => {
    const s = await setup();
    const a = (await s.req({ tree: "t1", kind: "pre_review", scope: "full" })).job;
    await s.q.claimNext(null);
    await s.q.complete(a.id, { commit: a.commit, exitCode: 0, logTail: "", runnerId: null });
    expect((await s.req({ tree: "t1", kind: "pre_review", scope: "quick" })).reused).toBe("passed");
    const q2 = (await s.req({ tree: "t2", kind: "pre_review", scope: "quick" })).job;
    await s.q.claimNext(null);
    await s.q.complete(q2.id, { commit: q2.commit, exitCode: 0, logTail: "", runnerId: null });
    expect((await s.req({ tree: "t2", kind: "pre_review", scope: "full" })).reused).toBeNull();
    expect((await s.req({ tree: "t2", kind: "pre_review", scope: "quick" })).reused).toBe("passed");
    // BOS-1043: a pre-review pass ran without the owner's list, so it never answers a merge request.
    const merge = await s.req({ tree: "t1" });
    expect(merge.reused).toBeNull();
    expect(merge.job.id).not.toBe(a.id);
    await s.close();
  });

  it("does not queue the same ticket twice on one tree, and a merge request lifts a queued pre-review job", async () => {
    const s = await setup();
    const ticketId = await s.ticket();
    const a = await s.req({ ticketId, tree: "x", kind: "pre_review" });
    const b = await s.req({ ticketId, tree: "x", kind: "merge" });
    expect(b.reused).toBe("live");
    expect(b.job.id).toBe(a.job.id);
    expect(b.job.kind).toBe("merge");
    await s.close();
  });

  it("a pre-review job claimed between the read and the lift is not turned into a merge job; the merge gets a fresh one (BOS-1390)", async () => {
    const s = await setup();
    const ticketId = await s.ticket();
    const a = (await s.req({ ticketId, tree: "r", kind: "pre_review" })).job;
    expect(a.state).toBe("queued");
    // Reproduce the race: a pump holds check_jobs_claim (a different lock from enqueue's), so it can claim the queued job and
    // dispatch it as pre-review between enqueue's read and the lift's UPDATE. enqueue runs inside db.transaction, so wrap the
    // tx it hands the callback: the first checkJobs UPDATE of a row (the lift) first marks the row running the way a pump does
    // (pglite is one connection, so a real claimNext would open a nested transaction and block), so the row is queued at the
    // read and running by the time the lift's WHERE is evaluated.
    const real = s.db as unknown as {
      transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
    };
    type Chain = { set: (v: unknown) => { where: (w: unknown) => Promise<unknown> } };
    let fired = false;
    const wrapTx = (tx: unknown) => {
      const t = tx as { update: (x: unknown) => Chain; execute: (q: unknown) => Promise<unknown> };
      return new Proxy(tx as object, {
        get(target, prop, recv) {
          if (prop !== "update") return Reflect.get(target, prop, recv);
          return (table: unknown) => {
            const upd = t.update(table);
            if (table !== checkJobs) return upd;
            return {
              set: (v: unknown) => {
                const after = upd.set(v);
                return {
                  where: (w: unknown) => {
                    const q = after.where(w) as unknown as { then: (a: (v: unknown) => unknown, b?: (e: unknown) => unknown) => Promise<unknown>; returning?: () => Promise<unknown> };
                    if (fired) return q;
                    fired = true;
                    // The pump claims the still-queued job first (state running, no owner's list in its dispatch), then the
                    // lift's own WHERE runs against the claimed row: the queued guard sees "running", so no row comes back.
                    const claim = () => (t.update(checkJobs) as Chain).set({ state: "running", startedAt: new Date() } as never).where(eq(checkJobs.id, a.id));
                    return {
                      then: (a: (v: unknown) => unknown, b?: (e: unknown) => unknown) => claim().then(() => q.then(a, b)),
                      returning: () => claim().then(() => (q.returning ? q.returning() : q as unknown as Promise<unknown>)),
                    };
                  },
                };
              },
            };
          };
        },
      });
    };
    const wrapped = new Proxy(s.db as object, {
      get(target, prop, recv) {
        if (prop !== "transaction") return Reflect.get(target, prop, recv);
        return (fn: (tx: unknown) => Promise<unknown>) => real.transaction((tx) => fn(wrapTx(tx)));
      },
    });
    const q = checkQueue(wrapped as never);
    const m = await q.enqueue({ companyId: s.companyId, projectId: s.projectId, ticketId, kind: "merge", commit: "c-r", tree: "r", requestedBy: null });
    expect(fired).toBe(true); // the lift's UPDATE ran (after the claim)
    // The claimed job was NOT turned into a merge job: it is still a running pre-review job.
    const after = (await s.db.select().from(checkJobs).where(eq(checkJobs.id, a.id)))[0]!;
    expect(after.state).toBe("running");
    expect(after.kind).toBe("pre_review");
    // The merge request got a fresh merge job instead of reusing the claimed one as "live".
    expect(m.reused).toBeNull();
    expect(m.job.id).not.toBe(a.id);
    expect(m.job.kind).toBe("merge");
    await s.close();
  });

  it("a merge request is never answered by a running pre-review job, which ran without the owner's list (BOS-1043)", async () => {
    const s = await setup();
    const ticketId = await s.ticket();
    const a = await s.req({ ticketId, tree: "r1", kind: "pre_review", scope: "full" });
    await s.q.claimNext(null);
    const b = await s.req({ ticketId, tree: "r1", kind: "merge" });
    expect(b.reused).toBeNull();
    expect(b.job.id).not.toBe(a.job.id);
    expect(b.job.kind).toBe("merge");
    await s.close();
  });

  it("a merge pass answers a later merge request on the same tree (BOS-1043)", async () => {
    const s = await setup();
    const m = (await s.req({ tree: "m1", kind: "merge" })).job;
    await s.q.claimNext(null);
    await s.q.complete(m.id, { commit: m.commit, exitCode: 0, logTail: "", runnerId: null });
    const again = await s.req({ tree: "m1", kind: "merge" });
    expect(again.reused).toBe("passed");
    expect(again.job.id).toBe(m.id);
    await s.close();
  });

  it("a later quick request never drops a queued full check, and concurrent requests for one tree queue one job", async () => {
    const s = await setup();
    const ticketId = await s.ticket();
    const full = (await s.req({ ticketId, tree: "a", kind: "pre_review", scope: "full" })).job;
    const quick = (await s.req({ ticketId, tree: "b", kind: "pre_review", scope: "quick" })).job;
    const status = await s.q.status(s.companyId);
    expect(status.queued.map((j) => j.id).sort()).toEqual([full.id, quick.id].sort());
    const t2 = await s.ticket();
    await Promise.all([s.req({ ticketId: t2, tree: "same", kind: "pre_review" }), s.req({ ticketId: t2, tree: "same", kind: "merge" })]);
    const rows = await s.db.select().from(checkJobs);
    expect(rows.filter((j) => j.tree === "same").length).toBe(1);
    await s.close();
  });

  it("a newer commit drops the ticket's older queued job with a reason", async () => {
    const s = await setup();
    const ticketId = await s.ticket();
    const old = (await s.req({ ticketId, tree: "old" })).job;
    const fresh = (await s.req({ ticketId, tree: "new" })).job;
    expect(fresh.id).not.toBe(old.id);
    const status = await s.q.status(s.companyId);
    expect(status.queued.map((j) => j.id)).toEqual([fresh.id]);
    expect(status.recent[0]).toMatchObject({ id: old.id, state: "cancelled" });
    expect(status.recent[0]!.reason).toMatch(/newer commit/);
    await s.close();
  });

  it("while main is red only fixes of main run; other merge jobs wait, pre-review jobs keep running", async () => {
    const s = await setup();
    await s.q.setMainState(s.projectId, "red", "deadbeef");
    const other = (await s.req({ tree: "o" })).job;
    const pre = (await s.req({ tree: "p", kind: "pre_review", scope: "quick" })).job;
    const fix = (await s.req({ tree: "f", fixesMain: true })).job;
    expect((await s.q.claimNext(null))[0]!.id).toBe(fix.id);
    await s.q.complete(fix.id, { commit: fix.commit, exitCode: 0, logTail: "", runnerId: null });
    expect((await s.q.claimNext(null))[0]!.id).toBe(pre.id);
    await s.q.complete(pre.id, { commit: pre.commit, exitCode: 0, logTail: "", runnerId: null });
    expect(await s.q.claimNext(null)).toEqual([]);
    const held = await s.q.status(s.companyId);
    expect(held.held.map((j) => j.id)).toEqual([other.id]);
    expect(held.main.find((m) => m.projectId === s.projectId)).toMatchObject({ state: "red", commit: "deadbeef" });
    expect((await s.q.setMainState(s.projectId, "green", "abc")).changed).toBe(true);
    expect((await s.q.claimNext(null))[0]!.id).toBe(other.id);
    await s.close();
  });

  it("ignores a late answer for another commit or a job that is no longer running", async () => {
    const s = await setup();
    await s.req({ tree: "a" });
    const running = (await s.q.claimNext(null))[0]!;
    expect(await s.q.complete(running.id, { commit: running.commit, exitCode: 0, logTail: "", runnerId: OTHER_RUNNER })).toBeNull();
    await s.q.progress(running.id, OTHER_RUNNER, "forged");
    expect((await s.q.claimNext(null)).length).toBe(0); // still running, not finished by the other runner
    expect(await s.q.complete(running.id, { commit: "someone-elses", exitCode: 0, logTail: "", runnerId: null })).toBeNull();
    expect((await s.q.complete(running.id, { commit: running.commit, exitCode: 0, logTail: "", runnerId: null }))?.state).toBe("passed");
    expect(await s.q.complete(running.id, { commit: running.commit, exitCode: 1, logTail: "", runnerId: null })).toBeNull();
    await s.close();
  });

  it("re-queues running jobs of a gone runner with a reason, and marks silent jobs stuck with a reason", async () => {
    const s = await setup();
    const a = (await s.req({ tree: "a" })).job;
    await s.q.claimNext(null, T(0));
    const requeued = await s.q.requeueRunning(null, "The runner disconnected; the check was put back in line.");
    expect(requeued.map((j) => j.id)).toEqual([a.id]);
    expect(requeued[0]!.reason).toMatch(/disconnected/);
    expect((await s.q.claimNext(null, T(1)))[0]!.id).toBe(a.id);
    expect(await s.q.sweepStuck(T(10), 20)).toEqual([]);
    const stuck = await s.q.sweepStuck(T(30), 20);
    expect(stuck).toHaveLength(1);
    expect(stuck[0]).toMatchObject({ state: "stuck" });
    expect(stuck[0]!.reason).toMatch(/No output/);
    await expect(s.q.cancel(a.id, " ")).rejects.toThrow(/reason/);
    await s.close();
  });

  // BOS-1228: the whole log of a failed job is kept, redacted, capped, readable by company and ticket, and pruned after 14 days.
  describe("kept full log", () => {
    // Fake secrets, made up for this test; none is a real credential.
    const FAKES = ["MY_API_KEY=hunter2fakevalue", "Bearer fakebearer1234567890", "postgres://svc:fakepassw0rd@db.internal/app", "Zq8Lm2Xv9Rt4Bn7Cw3Dk6Fh1Jg5Ps0Aa"];
    const dirty = (extra = "") => `FAIL  related tests (exit 1)\n${FAKES.join("\n")}\n${extra}`;

    it("stores a failed job's whole log with the planted secrets removed, and keeps a pass's log out", async () => {
      const s = await setup();
      const bad = (await s.req({ tree: "l1" })).job;
      await s.q.claimNext(null);
      const done = await s.q.complete(bad.id, { commit: bad.commit, exitCode: 1, logTail: "tail", runnerId: null, fullLog: dirty("x".repeat(20_000)) });
      expect(done?.state).toBe("failed");
      const kept = await s.q.readLog(s.companyId, bad.ticketId, bad.id);
      expect(kept?.log).toContain("FAIL  related tests");
      expect(kept!.log.length).toBeGreaterThan(20_000); // more than the 8 KB tail
      expect(kept!.log).not.toMatch(/hunter2fakevalue|fakebearer1234567890|fakepassw0rd|Zq8Lm2Xv9Rt4Bn7Cw3Dk6Fh1Jg5Ps0Aa/);
      expect(await s.q.logChars(bad.id)).toBe(kept!.chars);

      const good = (await s.req({ tree: "l2" })).job;
      await s.q.claimNext(null);
      await s.q.complete(good.id, { commit: good.commit, exitCode: 0, logTail: "", runnerId: null, fullLog: "fine" });
      expect(await s.q.logChars(good.id)).toBeNull();
      await s.close();
    });

    // BOS-2219: a stuck job never reports; its last output is kept as its log (redacted), so check_log shows where it stopped.
    it("keeps a stuck job's last output as its log, redacted, listed and readable", async () => {
      const s = await setup();
      const j = (await s.req({ tree: "st1" })).job;
      await s.q.claimNext(null, T(0));
      await s.q.progress(j.id, null, `PASS  typecheck @boss-man/server\n      tests related to @boss-man/server changes: 3m, still running (41 test files done)\n${FAKES.join("\n")}`, T(1));
      expect(await s.q.sweepStuck(T(30), 20)).toHaveLength(1);
      const kept = await s.q.readLog(s.companyId, j.ticketId, j.id);
      expect(kept?.log).toContain("still running (41 test files done)");
      expect(kept!.log).toMatch(/No output for 20 minutes/);
      expect(kept!.log).not.toMatch(/hunter2fakevalue|fakebearer1234567890|fakepassw0rd|Zq8Lm2Xv9Rt4Bn7Cw3Dk6Fh1Jg5Ps0Aa/);
      expect((await s.q.failedJobs(s.companyId, j.ticketId)).find((f) => f.jobId === j.id)).toMatchObject({ state: "stuck", logChars: kept!.chars });

      // Marked stuck by hand (markStuck) keeps it the same way; a job that printed nothing keeps none (nothing to show).
      const h = (await s.req({ tree: "st2" })).job;
      await s.q.claimNext(null, T(31));
      await s.q.progress(h.id, null, "FAIL  heavy phase: last line", T(32));
      await s.q.markStuck(h.id, "Stopped by hand: no output.");
      expect((await s.q.readLog(s.companyId, h.ticketId, h.id))?.log).toContain("FAIL  heavy phase: last line");
      const quiet = (await s.req({ tree: "st3" })).job;
      await s.q.claimNext(null, T(33));
      await s.q.markStuck(quiet.id, "Stopped by hand: no output.");
      expect(await s.q.logChars(quiet.id)).toBeNull();
      await s.close();
    });

    it("redacts again on the server even when the runner sent the secrets as they were", async () => {
      const s = await setup();
      const j = (await s.req({ tree: "l3" })).job;
      await s.q.claimNext(null);
      await s.q.complete(j.id, { commit: j.commit, exitCode: 2, logTail: "", runnerId: null, fullLog: dirty() });
      expect((await s.q.readLog(s.companyId, j.ticketId, null))?.log).not.toMatch(/hunter2fakevalue|fakebearer1234567890|fakepassw0rd|Zq8Lm2Xv9Rt4Bn7Cw3Dk6Fh1Jg5Ps0Aa/);
      await s.close();
    });

    it("cuts a huge log to the cap, keeping its start and its end", async () => {
      const s = await setup();
      const j = (await s.req({ tree: "l4" })).job;
      await s.q.claimNext(null);
      const huge = `START-LINE\n${"a ".repeat(1_200_000)}\nEND-LINE`;
      await s.q.complete(j.id, { commit: j.commit, exitCode: 1, logTail: "", runnerId: null, fullLog: huge });
      const kept = await s.q.readLog(s.companyId, j.ticketId, j.id);
      expect(kept!.chars).toBeLessThanOrEqual(FULL_LOG_MAX + 200);
      expect(kept!.log.startsWith("START-LINE")).toBe(true);
      expect(kept!.log.endsWith("END-LINE")).toBe(true);
      expect(kept!.log).toMatch(/characters cut from the middle/);
      await s.close();
    });

    it("is readable only for the company and ticket it belongs to", async () => {
      const s = await setup();
      const j = (await s.req({ tree: "l5" })).job;
      await s.q.claimNext(null);
      await s.q.complete(j.id, { commit: j.commit, exitCode: 1, logTail: "", runnerId: null, fullLog: "secret-free log" });
      expect(await s.q.readLog(OTHER_RUNNER, j.ticketId, j.id)).toBeNull(); // another company
      expect(await s.q.readLog(s.companyId, await s.ticket(), j.id)).toBeNull(); // another ticket
      expect((await s.q.readLog(s.companyId, j.ticketId, null))?.jobId).toBe(j.id); // newest, no job id
      await s.close();
    });

    it("deletes logs older than the retention period and no others", async () => {
      const s = await setup();
      const j = (await s.req({ tree: "l6" })).job;
      await s.q.claimNext(null);
      await s.q.complete(j.id, { commit: j.commit, exitCode: 1, logTail: "", runnerId: null, fullLog: "old" }, T(0));
      expect(await s.q.pruneLogs(new Date(T(0).getTime() + 13 * 86_400_000))).toBe(0);
      expect(await s.q.logChars(j.id)).not.toBeNull();
      expect(await s.q.pruneLogs(new Date(T(0).getTime() + 15 * 86_400_000))).toBe(1);
      expect(await s.q.logChars(j.id)).toBeNull();
      await s.close();
    });

    // BOS-1938 (the two tests BOS-1923's review noted as missing): complete() saves the step times, pruneLogs clears them after 14 days.
    // BOS-4026: complete() also saves per-file squeeze results and pruneLogs clears them after 14 days.
    it("saves the step times, squeeze results and whether the full check ran, and pruneLogs clears them after 14 days", async () => {
      const s = await setup();
      const j = (await s.req({ tree: "st1", kind: "pre_review", scope: "quick" })).job;
      await s.q.claimNext(null);
      await s.q.complete(
        j.id,
        {
          commit: j.commit,
          exitCode: 0,
          logTail: "",
          runnerId: null,
          stages: [{ name: "typecheck", seconds: 90 }, { name: "related tests", seconds: 120 }],
          squeeze: [{ file: "apps/server/test/a.test.ts", result: "pass" }, { file: "apps/server/test/b.test.ts", result: "failed" }],
          ranFull: true,
        },
        T(0),
      );
      const [saved] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, j.id));
      expect(JSON.parse(saved!.stages!)).toEqual([{ name: "typecheck", seconds: 90 }, { name: "related tests", seconds: 120 }]);
      expect(JSON.parse(saved!.squeeze!)).toEqual([{ file: "apps/server/test/a.test.ts", result: "pass" }, { file: "apps/server/test/b.test.ts", result: "failed" }]);
      expect(saved!.ranFull).toBe(true);
      // BOS-4296: a test step's file count and a skipped related-test step are saved with the step.
      const k = (await s.req({ tree: "st2", kind: "pre_review", scope: "quick" })).job;
      await s.q.claimNext(null);
      await s.q.complete(k.id, { commit: k.commit, exitCode: 0, logTail: "", runnerId: null, stages: [{ name: "related tests (apps/server)", seconds: 0, files: 0, skipped: true }, { name: "tests near x", seconds: 80, files: 14 }], ranFull: false }, T(0));
      const [counted] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, k.id));
      expect(JSON.parse(counted!.stages!)).toEqual([{ name: "related tests (apps/server)", seconds: 0, files: 0, skipped: true }, { name: "tests near x", seconds: 80, files: 14 }]);
      await s.q.pruneLogs(new Date(T(0).getTime() + 13 * 86_400_000));
      const [day13] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, j.id));
      expect(day13!.stages).not.toBeNull();
      expect(day13!.squeeze).not.toBeNull();
      await s.q.pruneLogs(new Date(T(0).getTime() + 15 * 86_400_000));
      const [pruned] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, j.id));
      expect(pruned!.stages).toBeNull();
      expect(pruned!.squeeze).toBeNull();
      expect(pruned!.ranFull).toBe(true);
      await s.close();
    });

    // BOS-1723: a check that failed before its first step sends no whole log; its tail is kept instead, so it can be read.
    it("keeps the tail as the log when a failed job sends no whole log, and still keeps nothing for a pass", async () => {
      const s = await setup();
      const j = (await s.req({ tree: "l7", kind: "pre_review", scope: "quick" })).job;
      await s.q.claimNext(null);
      await s.q.complete(j.id, { commit: j.commit, exitCode: null, logTail: "The runner could not start the check: fatal: invalid reference: c-l7", runnerId: null });
      const kept = await s.q.readLog(s.companyId, j.ticketId, j.id);
      expect(kept?.log).toContain("Only the end of the log reached the server");
      expect(kept?.log).toContain("fatal: invalid reference: c-l7");
      const ok = (await s.req({ tree: "l8", kind: "pre_review", scope: "quick" })).job;
      await s.q.claimNext(null);
      await s.q.complete(ok.id, { commit: ok.commit, exitCode: 0, logTail: "all passed", runnerId: null });
      expect(await s.q.logChars(ok.id)).toBeNull();
      await s.close();
    });

    it("reads a quick check's log whole, far past the old 8 KB tail", async () => {
      const s = await setup();
      const j = (await s.req({ tree: "l9", kind: "pre_review", scope: "quick" })).job;
      await s.q.claimNext(null);
      const log = `FAIL  apps/server/test/early.test.ts > an early test > fails\n${"passing line\n".repeat(5_000)}LAST-LINE`;
      await s.q.complete(j.id, { commit: j.commit, exitCode: 1, logTail: log.slice(-8192), runnerId: null, fullLog: log });
      const kept = await s.q.readLog(s.companyId, j.ticketId, j.id);
      expect(kept?.scope).toBe("quick");
      expect(kept?.log).toBe(log);
      await s.close();
    });
  });

  // BOS-1723: check_log without a jobId lists the ticket's failed jobs instead of picking the newest one silently.
  it("lists a ticket's failed and stuck jobs newest first, with the first failing line, and none of another ticket's", async () => {
    const s = await setup();
    const ticketId = await s.ticket();
    const first = (await s.req({ tree: "f1", ticketId, kind: "pre_review", scope: "quick" })).job;
    await s.q.claimNext(null, T(0));
    await s.q.complete(first.id, { commit: first.commit, exitCode: 1, logTail: "lint ok\n FAIL  test/a.test.ts > suite > breaks\n", runnerId: null, fullLog: "whole" }, T(1));
    const passed = (await s.req({ tree: "f2", ticketId, kind: "pre_review", scope: "quick" })).job;
    await s.q.claimNext(null, T(2));
    await s.q.complete(passed.id, { commit: passed.commit, exitCode: 0, logTail: "", runnerId: null }, T(3));
    const second = (await s.req({ tree: "f3", ticketId })).job;
    await s.q.claimNext(null, T(4));
    await s.q.complete(second.id, { commit: second.commit, exitCode: 1, logTail: "FAIL  typecheck (server)\n", runnerId: null }, T(5));
    const other = (await s.req({ tree: "f4" })).job;
    await s.q.claimNext(null, T(6));
    await s.q.complete(other.id, { commit: other.commit, exitCode: 1, logTail: "x", runnerId: null }, T(7));

    const list = await s.q.failedJobs(s.companyId, ticketId);
    expect(list.map((j) => j.jobId)).toEqual([second.id, first.id]);
    expect(list[0]).toMatchObject({ kind: "merge", firstLine: 'step "typecheck (server)" failed' });
    expect(list[1]).toMatchObject({ kind: "pre_review", scope: "quick", firstLine: "test/a.test.ts > suite > breaks", logChars: 5 });
    expect(await s.q.failedJobs(OTHER_RUNNER, ticketId)).toEqual([]);
    await s.close();
  });

  // BOS-4943: mergeBase and mergeBaseTree are stored only for merge jobs created from prepare(), never for pre_review or lifted pre_review jobs.
  it("stores mergeBase and mergeBaseTree only on merge jobs and leaves them null on pre_review and lifted pre_review jobs (BOS-4943)", async () => {
    const s = await setup();
    const baseSha = "a".repeat(40);
    const mergeJob = (await s.req({ tree: "mb1", kind: "merge", mergeBase: baseSha, mergeBaseTree: "tree-base" })).job;
    expect(mergeJob.mergeBase).toBe(baseSha);
    expect(mergeJob.mergeBaseTree).toBe("tree-base");

    const noBase = (await s.req({ tree: "mb1b", kind: "merge", mergeBase: null, mergeBaseTree: "tree-base" })).job;
    expect(noBase.mergeBase).toBeNull();
    expect(noBase.mergeBaseTree).toBeNull();

    const preJob = (await s.req({ tree: "mb2", kind: "pre_review", scope: "quick", mergeBase: baseSha, mergeBaseTree: "tree-base" })).job;
    expect(preJob.mergeBase).toBeNull();
    expect(preJob.mergeBaseTree).toBeNull();

    // A queued full pre_review job lifted to merge keeps its own branch commit, so mergeBase and mergeBaseTree must stay null.
    const tId = await s.ticket();
    const queuedPre = (await s.req({ ticketId: tId, tree: "mb3", kind: "pre_review", scope: "full" })).job;
    expect(queuedPre.mergeBase).toBeNull();
    expect(queuedPre.mergeBaseTree).toBeNull();
    const lifted = await s.q.enqueue({
      companyId: s.companyId,
      projectId: s.projectId,
      ticketId: tId,
      kind: "merge",
      scope: "full",
      commit: queuedPre.commit,
      tree: "mb3",
      mergeBase: baseSha,
      mergeBaseTree: "tree-base",
    });
    expect(lifted.reused).toBe("live");
    expect(lifted.job.id).toBe(queuedPre.id);
    expect(lifted.job.kind).toBe("merge");
    expect(lifted.job.mergeBase).toBeNull();
    expect(lifted.job.mergeBaseTree).toBeNull();
    await s.close();
  });

  // BOS-4943: a narrowed merge pass (non-null mergeBase) covers only the browser tests for that base, so it can only answer
  // a merge request with the same base commit or same base tree (e.g. a restart rebuild of identical code ahead), never a
  // different base, an un-narrowed merge request, or a pre-review request on the same tree.
  it("only reuses a passed merge job on the same tree when mergeBase is null or matches by commit or base tree (BOS-4943)", async () => {
    const s = await setup();
    const baseA1 = "a".repeat(40);
    const baseA2 = "c".repeat(40);
    const baseB = "b".repeat(40);
    const cmd = "scripts/check-quick.sh";

    const narrowed = (await s.req({ tree: "same-tree", kind: "merge", command: cmd, mergeBase: baseA1, mergeBaseTree: "tree-A" })).job;
    await s.q.claimNext(null);
    await s.q.complete(narrowed.id, { commit: narrowed.commit, exitCode: 0, logTail: "ok", runnerId: null });

    // Same mergeBase commit: safe to reuse (even when mergeBaseTree is null, e.g. head on main after A landed).
    const sameCommit = await s.req({ tree: "same-tree", kind: "merge", command: cmd, mergeBase: baseA1, mergeBaseTree: null });
    expect(sameCommit.reused).toBe("passed");
    expect(sameCommit.job.id).toBe(narrowed.id);

    // Different mergeBase commit SHA (re-prepared after restart) with the exact same base tree: safe to reuse.
    const sameBaseTree = await s.req({ tree: "same-tree", kind: "merge", command: cmd, mergeBase: baseA2, mergeBaseTree: "tree-A" });
    expect(sameBaseTree.reused).toBe("passed");
    expect(sameBaseTree.job.id).toBe(narrowed.id);

    // Different mergeBase and different base tree (e.g. A stacked on B instead of B stacked on A): must NOT reuse.
    const diffTree = await s.req({ tree: "same-tree", kind: "merge", command: cmd, mergeBase: baseB, mergeBaseTree: "tree-B" });
    expect(diffTree.reused).toBeNull();
    expect(diffTree.job.id).not.toBe(narrowed.id);
    expect(diffTree.job.mergeBase).toBe(baseB);
    expect(diffTree.job.mergeBaseTree).toBe("tree-B");

    // Different mergeBase with null base tree (e.g. head on a new main): must NOT reuse.
    const diffNoTree = await s.req({ tree: "same-tree", kind: "merge", command: cmd, mergeBase: baseB, mergeBaseTree: null });
    expect(diffNoTree.reused).toBeNull();
    expect(diffNoTree.job.id).not.toBe(narrowed.id);
    expect(diffNoTree.job.mergeBase).toBe(baseB);
    expect(diffNoTree.job.mergeBaseTree).toBeNull();

    // Un-narrowed merge request (mergeBase: null): must NOT reuse a narrowed pass.
    const unnarrowedReq = await s.req({ tree: "same-tree", kind: "merge", command: cmd, mergeBase: null });
    expect(unnarrowedReq.reused).toBeNull();
    expect(unnarrowedReq.job.id).not.toBe(narrowed.id);
    expect(unnarrowedReq.job.mergeBase).toBeNull();

    // Pre-review request on the same tree: must NOT reuse a narrowed merge pass.
    const preReq = await s.req({ tree: "same-tree", kind: "pre_review", scope: "quick", command: cmd });
    expect(preReq.reused).toBeNull();
    expect(preReq.job.id).not.toBe(narrowed.id);
    expect(preReq.job.mergeBase).toBeNull();

    // An un-narrowed merge pass (mergeBase: null, compared against origin/main) still answers any mergeBase on the same tree.
    const fullPass = (await s.req({ tree: "full-tree", kind: "merge", command: cmd, mergeBase: null })).job;
    await s.db.update(checkJobs).set({ state: "passed", exitCode: 0, endedAt: new Date() }).where(eq(checkJobs.id, fullPass.id));
    const afterFull = await s.req({ tree: "full-tree", kind: "merge", command: cmd, mergeBase: baseA1, mergeBaseTree: "tree-A" });
    expect(afterFull.reused).toBe("passed");
    expect(afterFull.job.id).toBe(fullPass.id);
    await s.close();
  });

  it("reuses a ticket's live merge job when base tree matches across commit rebuilds, and refuses when base differs (BOS-4943)", async () => {
    const s = await setup();
    const tId = await s.ticket();
    const baseA1 = "a".repeat(40);
    const baseA2 = "c".repeat(40);
    const baseB = "b".repeat(40);
    const cmd = "scripts/check-quick.sh";

    const q1 = (await s.req({ ticketId: tId, commit: "1".repeat(40), tree: "live-tree", kind: "merge", command: cmd, mergeBase: baseA1, mergeBaseTree: "tree-A" })).job;
    const sameLive = await s.req({ ticketId: tId, commit: "2".repeat(40), tree: "live-tree", kind: "merge", command: cmd, mergeBase: baseA2, mergeBaseTree: "tree-A" });
    expect(sameLive.reused).toBe("live");
    expect(sameLive.job.id).toBe(q1.id);
    // Queued reuse via mergeBaseTree moves commit and mergeBase together (like retarget) so HEAD^1 === BOSSMAN_MERGE_BASE.
    expect(sameLive.job.mergeBase).toBe(baseA2);
    expect(sameLive.job.commit).toBe("2".repeat(40));

    // Same ticket, same tree, genuinely different base while queued: supersedes q1 and queues a fresh job with baseB.
    const diffQueued = await s.req({ ticketId: tId, tree: "live-tree", kind: "merge", command: cmd, mergeBase: baseB, mergeBaseTree: "tree-B" });
    expect(diffQueued.reused).toBeNull();
    expect(diffQueued.job.id).not.toBe(q1.id);
    expect(diffQueued.job.mergeBase).toBe(baseB);
    expect(diffQueued.job.mergeBaseTree).toBe("tree-B");
    const [q1Row] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, q1.id));
    expect(q1Row!.state).toBe("cancelled");

    // While running with (baseB, tree-B), a rebuilt commit with the same base tree reuses it without mutating commit/mergeBase,
    // while a different base does not.
    await s.q.claimNext(null);
    const sameRunning = await s.req({ ticketId: tId, tree: "live-tree", kind: "merge", command: cmd, mergeBase: "d".repeat(40), mergeBaseTree: "tree-B" });
    expect(sameRunning.reused).toBe("live");
    expect(sameRunning.job.id).toBe(diffQueued.job.id);
    expect(sameRunning.job.commit).toBe(diffQueued.job.commit);
    expect(sameRunning.job.mergeBase).toBe(baseB);

    // After the rebuilt base ("d"*40) lands on main with tree-B, a head-on-main request (mergeBaseTree: null) still reuses
    // the running job via projects.mainStateTree; a different main commit does not.
    await s.q.setMainState(s.projectId, "green", "d".repeat(40), new Date(), "tree-B");
    const afterLand = await s.req({ ticketId: tId, tree: "live-tree", kind: "merge", command: cmd, mergeBase: "d".repeat(40), mergeBaseTree: null });
    expect(afterLand.reused).toBe("live");
    expect(afterLand.job.id).toBe(diffQueued.job.id);

    // Updating mainStateCommit without a tree clears mainStateTree so an older tree never attaches to a new commit.
    await s.q.setMainState(s.projectId, "green", "e".repeat(40));
    const afterOtherMain = await s.req({ ticketId: tId, tree: "live-tree", kind: "merge", command: cmd, mergeBase: "e".repeat(40), mergeBaseTree: null });
    expect(afterOtherMain.reused).toBeNull();
    expect(afterOtherMain.job.id).not.toBe(diffQueued.job.id);

    const diffRunning = await s.req({ ticketId: tId, tree: "live-tree", kind: "merge", command: cmd, mergeBase: baseA1, mergeBaseTree: "tree-A" });
    expect(diffRunning.reused).toBeNull();
    expect(diffRunning.job.id).not.toBe(diffQueued.job.id);
    expect(diffRunning.job.mergeBase).toBe(baseA1);
    expect(diffRunning.job.mergeBaseTree).toBe("tree-A");
    await s.close();
  });
});
