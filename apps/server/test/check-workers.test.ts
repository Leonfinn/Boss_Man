// BOS-1435 (DR-060): check workers take the jobs the company runner has no free slot for. PGlite, the real worker service
// and queue, and fake sockets for the runner and the workers.
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, checkWorkers, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, CHECK_SLOTS_KEY, MAX_CHECK_SLOTS, checkQueue } from "../src/services/check-queue.js";
import { DEPLOY_WAIT_KEY } from "../src/services/deploy-wait-hold.js";
import { checkDispatcher } from "../src/services/check-dispatcher.js";
import { checkIdleService, IDLE_CEO_AFTER_MS } from "../src/services/check-idle.js";
import { BUNDLE_FEATURE, WORKER_REPLACED_CLOSE, checkWorkersService, workerLimit, workerMemoryWarning } from "../src/services/check-workers.js";
import { hashToken } from "../src/auth.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const COMMIT = "a".repeat(40);
const OTHER = "b".repeat(40);

async function setup(opts: { runnerSlots?: number; graceMs?: number } = {}) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(checkWorkers);
  await db.delete(settings);
  await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
  await db.insert(settings).values({ key: CHECK_SLOTS_KEY, value: opts.runnerSlots ?? 1 });
  const company = async (name: string) => {
    const [co] = await db.insert(companies).values({ name: `${name} ${Math.random()}` }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
    const [r] = await db.insert(runners).values({ companyId: co!.id, tokenHash: `h${Math.random()}`, imageCommit: COMMIT } as never).returning();
    const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude", instructions: "x" } as never).returning();
    return { id: co!.id, projectId: p!.id, runnerId: r!.id, agentId: a!.id };
  };
  const co = await company("Co");
  const workers = checkWorkersService(db);
  const toRunner: Array<{ runnerId: string; command: any }> = [];
  const toWorker: Array<{ workerId: string; command: any }> = [];
  const closed: Array<{ workerId: string; code: number }> = [];
  let runnerUp = true;
  const removed: string[] = [];
  // setRunnerUp(false): the runner takes no checks itself (as if its slots were full), but stays connected, because since
  // BOS-1436 a worker gets its code only through the company runner.
  const makeDispatcher = (ws: ReturnType<typeof checkWorkersService>) =>
    checkDispatcher(db, {
      send: (runnerId, command) => (runnerUp || command.type !== "check.run" ? (toRunner.push({ runnerId, command }), true) : false),
      isConnected: () => true,
      can: () => runnerUp,
      workers: ws,
      workerGraceMs: opts.graceMs ?? 30,
      // BOS-1436: the runner "packs" at once; the code itself is covered in check-bundles.test.ts.
      bundles: { store: { remove: (id) => void removed.push(id), sweep: () => [] }, canPack: () => true, pack: async () => ({ sha256: "f".repeat(64), bytes: 1, mainRef: "refs/remotes/origin/main", mainCommit: COMMIT, empty: false }) },
    });
  const dispatcher = makeDispatcher(workers);
  // A worker's job starts once its code is packed, after pump returns: every async call here waits for that too.
  // Synchronous readers (like idleSlots) return their value directly so runtime behavior matches `typeof dispatcher`.
  const wrap = (t: typeof dispatcher) =>
    new Proxy(t, {
      get: (target, k) => {
        const v = (target as Record<string | symbol, unknown>)[k];
        if (typeof v !== "function" || k === "settled") return v;
        return (...a: unknown[]) => {
          const r = (v as (...x: unknown[]) => unknown)(...a);
          return r && typeof (r as PromiseLike<unknown>).then === "function"
            ? Promise.resolve(r).then(async (out) => (await target.settled(), out))
            : r;
        };
      },
    }) as typeof dispatcher;
  const d = wrap(dispatcher);
  // A fresh queue and dispatcher over the same database, with no worker connections carried over (a server restart).
  const restart = () => {
    const ws = checkWorkersService(db);
    return { d: wrap(makeDispatcher(ws)), workers: ws, q: checkQueue(db) };
  };
  const q = checkQueue(db);
  let n = 0;
  const req = async (c: typeof co, extra: Record<string, unknown> = {}) => {
    n++;
    const [t] = await db.insert(tickets).values({ companyId: c.id, projectId: c.projectId, title: `T${n}`, number: n }).returning();
    return (await q.enqueue({ companyId: c.id, projectId: c.projectId, ticketId: t!.id, kind: "pre_review", scope: "quick", commit: `c${n}`.padEnd(8, "0"), tree: `tree-${n}-${Math.random()}`, requestedBy: c.agentId, ...extra } as never)).job;
  };
  /** Adds a worker and connects it with a fake socket, as the socket route does after hello. */
  const worker = async (o: { companyIds?: string[]; slots?: number; reported?: number; features?: string[]; commit?: string | null; enabled?: boolean; threads?: number | null; memoryMb?: number | null } = {}) => {
    const { worker: w, token } = await workers.register({ name: `W${Math.random()}`, companyIds: o.companyIds ?? [co.id], slots: o.slots ?? 1, checkThreads: o.threads ?? null, checkMemoryMb: o.memoryMb ?? null, enabled: o.enabled ?? true });
    const features = o.features ?? ["check-jobs", BUNDLE_FEATURE];
    await workers.touch(w.id, { imageCommit: o.commit === null ? undefined : (o.commit ?? COMMIT), imageVersion: "1", checkSlots: o.reported, features });
    const release = workers.connect(w.id, (command) => (toWorker.push({ workerId: w.id, command }), true), (code) => void closed.push({ workerId: w.id, code }), features);
    return { id: w.id, token, release };
  };
  const job = async (id: string) => (await db.select().from(checkJobs).where(eq(checkJobs.id, id)))[0]!;
  return { db, d, q, co, company, workers, worker, req, job, toRunner, toWorker, closed, restart, setRunnerUp: (v: boolean) => (runnerUp = v) };
}

const ran = (sent: Array<{ command: any }>) => sent.filter((s) => s.command.type === "check.run").map((s) => s.command.jobId);

describe("check workers: scheduling (BOS-1435)", () => {
  it("fills the company runner first; a worker takes only what is left, and the job records the worker", async () => {
    const s = await setup({ runnerSlots: 1 });
    const w = await s.worker({ slots: 2 });
    const a = await s.req(s.co);
    const b = await s.req(s.co);
    const c = await s.req(s.co);
    const e = await s.req(s.co);
    await s.d.pump();
    expect(ran(s.toRunner)).toEqual([a.id]);
    expect(ran(s.toWorker)).toEqual([b.id, c.id]);
    const onWorker = await s.job(b.id);
    expect(onWorker).toMatchObject({ state: "running", workerId: w.id, runnerId: null });
    expect(await s.job(a.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId, workerId: null });
    expect((await s.job(e.id)).state).toBe("queued");
  });

  it("with no worker the runner's claims are exactly as before (one slot, the rest wait)", async () => {
    const s = await setup({ runnerSlots: 1 });
    const a = await s.req(s.co);
    const b = await s.req(s.co);
    await s.d.pump();
    expect(ran(s.toRunner)).toEqual([a.id]);
    expect((await s.job(b.id)).state).toBe("queued");
    expect(await s.d.capacity(s.co.id)).toBe(1);
  });

  it("a worker that never connected shows the can't-find-the-address hint, not only 'has not connected yet' (BOS-1601)", async () => {
    const s = await setup({ runnerSlots: 1 });
    const { worker: w } = await s.workers.register({ name: "never", companyIds: [s.co.id], slots: 1, checkThreads: null, checkMemoryMb: null, enabled: true });
    const row = (await s.workers.list()).find((x) => x.id === w.id)!;
    expect(row.reason).toMatch(/Has not connected yet/);
    expect(row.reason).toMatch(/Can't find the address.*ENOTFOUND.*Tailscale name.*tailnet.*local network address/s);
  });

  it("gives no job to a worker that can't fetch code yet, is built from another commit, is off or isn't set up for the company, and says why", async () => {
    const s = await setup({ runnerSlots: 1 });
    const other = await s.company("Other");
    const noBundle = await s.worker({ features: ["check-jobs"] });
    const oldCommit = await s.worker({ commit: OTHER });
    const off = await s.worker({ enabled: false });
    const elsewhere = await s.worker({ companyIds: [other.id] });
    await s.req(s.co);
    await s.req(s.co);
    await s.d.pump();
    expect(ran(s.toWorker)).toEqual([]);
    const list = await s.workers.list();
    const by = (id: string) => list.find((x) => x.id === id)!;
    expect(by(noBundle.id).reason).toMatch(/can't fetch the code/);
    expect(by(oldCommit.id).reason).toBeNull();
    expect(by(oldCommit.id).companies[0]).toMatchObject({ ready: false, reason: expect.stringMatching(/its commit differs from your runner's.*one time only/) });
    expect(by(off.id).reason).toBe("Turned off.");
    expect(by(elsewhere.id).companies[0]!.id).toBe(other.id);
    const w = await s.workers.get(elsewhere.id);
    expect(s.workers.readiness(w!, s.co.id, COMMIT)).toEqual({ ok: false, reason: "Not set up for this company." });
    expect(await s.d.capacity(s.co.id)).toBe(1);
  });

  it("gives no job when the runner's image commit is unknown, and none to a worker that hasn't said its commit", async () => {
    const s = await setup({ runnerSlots: 1 });
    await s.db.update(runners).set({ imageCommit: null }).where(eq(runners.id, s.co.runnerId));
    await s.worker();
    await s.req(s.co);
    await s.req(s.co);
    await s.d.pump();
    expect(ran(s.toWorker)).toEqual([]);
    await s.db.update(runners).set({ imageCommit: COMMIT }).where(eq(runners.id, s.co.runnerId));
    const quiet = await s.worker({ commit: null });
    expect((await s.workers.list()).find((x) => x.id === quiet.id)!.reason).toMatch(/hasn't said which tools or commit/);
  });

  // BOS-1570: a runner update (new commit, same tools) must not idle a worker; only a tool change does, and it says which.
  describe("toolchain match (BOS-1570)", () => {
    const TOOLS = { node: "22.11.0", pnpm: "10.28.0", git: "2.39.5" };
    const tc = (tools: Record<string, string>, fingerprint?: string) => ({ fingerprint: fingerprint ?? JSON.stringify(Object.entries(tools).sort()).replace(/\W/g, "").padEnd(64, "0").slice(0, 64), tools });
    const withTools = async (s: Awaited<ReturnType<typeof setup>>, workerTc: ReturnType<typeof tc> | null, runnerTc: ReturnType<typeof tc> | null, o: { workerCommit?: string | null; runnerCommit?: string | null } = {}) => {
      await s.db.update(runners).set({ toolchain: runnerTc, imageCommit: o.runnerCommit === undefined ? COMMIT : o.runnerCommit }).where(eq(runners.id, s.co.runnerId));
      const { worker: w } = await s.workers.register({ name: `W${Math.random()}`, companyIds: [s.co.id], slots: 1, checkThreads: null, checkMemoryMb: null, enabled: true });
      await s.workers.touch(w.id, { imageCommit: o.workerCommit === null ? undefined : (o.workerCommit ?? OTHER), toolchain: workerTc ?? undefined, imageVersion: "1", features: ["check-jobs", BUNDLE_FEATURE] });
      s.workers.connect(w.id, () => true, () => undefined, ["check-jobs", BUNDLE_FEATURE]);
      return (await s.workers.get(w.id))!;
    };

    it("takes jobs with a different commit when the tools match, with no owner action", async () => {
      const s = await setup({ runnerSlots: 1 });
      const w = await withTools(s, tc(TOOLS), tc(TOOLS));
      expect(s.workers.readiness(w, s.co.id, COMMIT, tc(TOOLS))).toEqual({ ok: true, limit: 1 });
      expect((await s.workers.eligible(s.co.id)).map((e) => e.id)).toEqual([w.id]);
      // The commit is information only: a worker with no commit at all still matches.
      const bare = await withTools(s, tc(TOOLS), tc(TOOLS), { workerCommit: null });
      expect((await s.workers.eligible(s.co.id)).map((e) => e.id)).toContain(bare.id);
    });

    // BOS-1606: playwright is one-way. Same fingerprint either way; only a worker lacking what the runner has goes idle.
    it("keeps a worker without playwright idle when the runner has it, but lets one with an extra playwright work", async () => {
      const s = await setup({ runnerSlots: 1 });
      const PW = { ...TOOLS, playwright: "1.64.1" };
      const fp = tc(TOOLS).fingerprint;
      const lacking = await withTools(s, tc(TOOLS, fp), tc(PW, fp));
      expect(s.workers.readiness(lacking, s.co.id, COMMIT, tc(PW, fp))).toMatchObject({ ok: false, reason: expect.stringMatching(/playwright missing here, 1\.64\.1 on your runner/) });
      const extra = await withTools(s, tc(PW, fp), tc(TOOLS, fp));
      expect(s.workers.readiness(extra, s.co.id, COMMIT, tc(TOOLS, fp))).toEqual({ ok: true, limit: 1 });
      expect(s.workers.readiness(extra, s.co.id, COMMIT, tc(PW, fp))).toEqual({ ok: true, limit: 1 });
      expect(s.workers.readiness(lacking, s.co.id, COMMIT, tc(TOOLS, fp))).toEqual({ ok: true, limit: 1 });
    });

    it("keeps a connected worker taking queued jobs after an update hold lifts and the runner rebuilt onto a newer Node minor/patch of the same major, even with old raw fingerprints (BOS-4073)", async () => {
      const s = await setup({ runnerSlots: 1 });
      const workerTools = { ...TOOLS, node: "22.23.0" };
      const runnerTools = { ...TOOLS, node: "22.24.0" };
      // Distinct pre-BOS-4073 fingerprints hashed from the full Node version strings: matching reads the tool maps directly.
      const w = await withTools(s, tc(workerTools, "a".repeat(64)), tc(runnerTools, "b".repeat(64)));
      expect(s.workers.readiness(w, s.co.id, COMMIT, tc(runnerTools, "b".repeat(64)))).toEqual({ ok: true, limit: 1 });
      expect((await s.workers.eligible(s.co.id)).map((e) => e.id)).toEqual([w.id]);
      // Server update hold is active: merge checks wait; lifting the hold dispatches to both runner and worker on the next pass.
      await s.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "window", approvedAt: new Date().toISOString() } });
      const a = await s.req(s.co, { kind: "merge", scope: "full" });
      const b = await s.req(s.co, { kind: "merge", scope: "full" });
      await s.d.pump();
      expect((await s.job(a.id)).state).toBe("queued");
      expect((await s.job(b.id)).state).toBe("queued");
      await s.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
      await s.d.pump();
      expect((await s.job(a.id)).runnerId).toBe(s.co.runnerId);
      // BOS-4581: with two slots, the second non-fixesMain merge waits and the last quick-capable slot stays open, so a
      // quick check takes the worker's slot instead.
      expect((await s.job(b.id)).state).toBe("queued");
      const c = await s.req(s.co, { kind: "pre_review", scope: "quick" });
      await s.d.pump();
      expect((await s.job(c.id)).workerId).toBe(w.id);
      expect(await s.job(b.id)).toMatchObject({ state: "queued" });
      expect((await s.q.status(s.co.id)).running).toHaveLength(2);
      expect(s.d.idleSlots(s.co.id)).toEqual([]);
    });

    it("goes idle when a Node major or another tool differs, names the tool, and surfaces in idleSlots while work waits (BOS-1570, BOS-4073)", async () => {
      const s = await setup({ runnerSlots: 1 });
      const w = await withTools(s, tc({ ...TOOLS, node: "20.19.0" }), tc({ ...TOOLS, node: "22.24.0" }));
      expect(await s.workers.eligible(s.co.id)).toEqual([]);
      const row = (await s.workers.list()).find((x) => x.id === w.id)!;
      expect(row.companies[0]!.reason).toMatch(/Out of date.*node 20\.19\.0 here, 22\.24\.0 on your runner.*Redeploy.*no file edit/);
      const a = await s.req(s.co, { kind: "merge", scope: "full" });
      const b = await s.req(s.co, { kind: "pre_review", scope: "quick" });
      await s.d.pump();
      expect((await s.job(a.id)).runnerId).toBe(s.co.runnerId);
      expect((await s.job(b.id)).state).toBe("queued");
      expect((await s.q.status(s.co.id)).running).toHaveLength(1);
      const [idle] = s.d.idleSlots(s.co.id);
      expect(idle).toMatchObject({ machineKey: `worker:${w.id}`, code: "not_ready", expected: false, jobId: b.id });
      expect(idle!.text).toMatch(/out of date.*node 20\.19\.0 here, 22\.24\.0 on your runner/i);
      // Shifting the oldest queued job keeps the worker's idle clock instead of resetting the 5-minute alarm.
      const since = idle!.since.getTime();
      const c = await s.req(s.co, { kind: "pre_review", scope: "quick" });
      await s.q.cancel(b.id, "dropped");
      await s.d.pump();
      expect(s.d.idleSlots(s.co.id)[0]).toMatchObject({ jobId: c.id, code: "not_ready" });
      expect(s.d.idleSlots(s.co.id)[0]!.since.getTime()).toBe(since);
    });

    it("says 'worker code too old' when a worker's protocol is refused, instead of a bare Offline", async () => {
      const s = await setup({ runnerSlots: 1 });
      const { worker: w } = await s.workers.register({ name: "Old", companyIds: [s.co.id], slots: 1, checkThreads: null, checkMemoryMb: null, enabled: true });
      s.workers.refuse(w.id, 0);
      const row = (await s.workers.list()).find((x) => x.id === w.id)!;
      expect(row.reason).toMatch(/Out of date: worker code too old \(it speaks protocol 0, your server needs 1\).*Redeploy/);
    });

    it("falls back to the commit when either side can't report its tools", async () => {
      const s = await setup({ runnerSlots: 1 });
      const oldWorker = await withTools(s, null, tc(TOOLS), { workerCommit: COMMIT });
      expect(s.workers.readiness(oldWorker, s.co.id, COMMIT, tc(TOOLS))).toEqual({ ok: true, limit: 1 });
      const oldRunner = await withTools(s, tc(TOOLS), null, { workerCommit: OTHER });
      expect(s.workers.readiness(oldRunner, s.co.id, COMMIT, null)).toMatchObject({ ok: false, reason: expect.stringMatching(/rebuild the runner/) });
    });
  });

  it("caps a worker at the smaller of the owner's slots and what it reports, and counts its slots across companies", async () => {
    const s = await setup({ runnerSlots: 1 });
    const other = await s.company("Other");
    const w = await s.worker({ companyIds: [s.co.id, other.id], slots: 4, reported: 1 });
    expect(await s.d.capacity(s.co.id)).toBe(2);
    s.setRunnerUp(false); // both runners away: only the worker runs anything
    const a = await s.req(s.co);
    const b = await s.req(other);
    await s.d.pump();
    expect(ran(s.toWorker)).toHaveLength(1);
    const running = await s.db.select().from(checkJobs).where(eq(checkJobs.workerId, w.id));
    expect(running).toHaveLength(1);
    expect([a.id, b.id]).toContain(running[0]!.id);
  });

  it("keeps the long-job reserve per machine: with two slots a merge can't take the worker's last one while a quick check waits", async () => {
    const s = await setup({ runnerSlots: 1 });
    s.setRunnerUp(false);
    await s.worker({ slots: 2, reported: 2 });
    const m1 = await s.req(s.co, { kind: "merge", scope: "full" });
    const m2 = await s.req(s.co, { kind: "merge", scope: "full" });
    const quick = await s.req(s.co);
    await s.d.pump();
    expect(ran(s.toWorker).sort()).toEqual([m1.id, quick.id].sort());
    expect((await s.job(m2.id)).state).toBe("queued");
  });

  it("BOS-4292 (DR-082 reverted): runner 3 slots + worker 2, a busy line: each machine keeps its own quick slot, so 3 merge checks and 2 quick run, not 4 and 1", async () => {
    const s = await setup({ runnerSlots: 3 });
    await s.worker({ slots: 2, reported: 2 });
    for (let i = 0; i < 6; i++) await s.req(s.co, { kind: "merge", scope: "full" });
    await s.req(s.co);
    await s.req(s.co);
    await s.d.pump();
    const rows = await s.db.select().from(checkJobs).where(eq(checkJobs.state, "running"));
    expect(rows.filter((r) => !r.workerId).map((r) => r.kind).sort()).toEqual(["merge", "merge", "pre_review"]);
    expect(rows.filter((r) => r.workerId).map((r) => r.kind).sort()).toEqual(["merge", "pre_review"]);
  });

  it("BOS-4581: the last free slot kept open for incoming quick checks is expected and raises no idle-capacity fault after 5 minutes", async () => {
    const s = await setup({ runnerSlots: 2 });
    const m1 = await s.req(s.co, { kind: "merge", scope: "full" });
    const m2 = await s.req(s.co, { kind: "merge", scope: "full" });
    await s.d.pump(); // m1 starts
    await s.d.pump(); // m2 is held by the kept slot
    expect(await s.job(m1.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId });
    expect(await s.job(m2.id)).toMatchObject({ state: "queued" });
    const idle = s.d.idleSlots(s.co.id);
    expect(idle).toHaveLength(1);
    expect(idle[0]).toMatchObject({ jobId: m2.id, code: "reserve", expected: true });
    expect(idle[0]!.text).toBe("the last free slot is kept open for incoming quick checks");
    const faults: unknown[] = [];
    const svc = checkIdleService({
      slots: () => s.d.idleSlots(s.co.id),
      fault: async (f) => {
        faults.push(f);
        return null;
      },
      now: () => new Date(Date.now() + IDLE_CEO_AFTER_MS + 60_000),
    });
    await svc.run();
    expect(faults).toEqual([]);
  });

  it("BOS-4203/BOS-4581: on a busy two-machine host with merges queued, exactly one more merge starts and the last quick-capable slot stays free; another company's own checks change nothing", async () => {
    const s = await setup({ runnerSlots: 2 });
    const w = await s.worker({ slots: 2, reported: 2 });
    const other = await s.company("Other");
    const ob = await s.req(other);
    await s.d.pump();
    expect(await s.job(ob.id)).toMatchObject({ state: "running", runnerId: other.runnerId, workerId: null });
    // Company A: two quick checks fill the runner, a merge then runs on the worker, then one runner quick check finishes.
    const qa = await s.req(s.co);
    const qb = await s.req(s.co);
    await s.d.pump();
    expect(await s.job(qa.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId });
    expect(await s.job(qb.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId });
    const m0 = await s.req(s.co, { kind: "merge", scope: "full" });
    await s.d.pump();
    expect(await s.job(m0.id)).toMatchObject({ state: "running", workerId: w.id, runnerId: null });
    await s.q.complete(qb.id, { commit: qb.commit, exitCode: 0, logTail: "", runnerId: s.co.runnerId });
    // One free slot on the runner and one on the worker; the runner has a running quick check, the worker a running merge.
    const m1 = await s.req(s.co, { kind: "merge", scope: "full" });
    const m2 = await s.req(s.co, { kind: "merge", scope: "full" });
    await s.d.pump();
    expect(await s.job(m1.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId });
    expect(await s.job(m2.id)).toMatchObject({ state: "queued" });
    const running = await s.db.select().from(checkJobs).where(and(eq(checkJobs.companyId, s.co.id), eq(checkJobs.state, "running")));
    expect(running.filter((r) => r.kind === "merge")).toHaveLength(2); // m0 and m1 only
    expect(running).toHaveLength(3); // no slot counted twice (2 runner + 2 worker slots, 3 used)
    // The one free quick-capable slot (the worker's) takes A's next quick check.
    const qc = await s.req(s.co);
    await s.d.pump();
    expect(await s.job(qc.id)).toMatchObject({ state: "running", workerId: w.id, runnerId: null });
    expect(await s.job(m2.id)).toMatchObject({ state: "queued" });
    expect(await s.job(ob.id)).toMatchObject({ state: "running", runnerId: other.runnerId });
  });

  it("BOS-4203/BOS-4581 (Rex): a shared worker full of another company's checks still reserves this company's last quick-capable runner slot", async () => {
    const s = await setup({ runnerSlots: 2 });
    const other = await s.company("Other");
    const w = await s.worker({ slots: 2, reported: 2, companyIds: [s.co.id, other.id] });
    // Company B fills the shared 2-slot worker with its own running checks.
    const bTickets = await s.db.insert(tickets).values([
      { companyId: other.id, projectId: other.projectId, title: "B1", number: 901 },
      { companyId: other.id, projectId: other.projectId, title: "B2", number: 902 },
    ]).returning();
    await s.db.insert(checkJobs).values(
      bTickets.map((t, i) => ({
        companyId: other.id,
        projectId: other.projectId,
        ticketId: t.id,
        kind: "pre_review",
        scope: "quick",
        commit: `b${i}`,
        tree: `bt${i}`,
        state: "running",
        workerId: w.id,
        startedAt: new Date(),
        lastOutputAt: new Date(),
      })),
    );
    // Company A's 2-slot runner is free, but the shared worker has no free slot for A; 2 merges are queued.
    const m1 = await s.req(s.co, { kind: "merge", scope: "full" });
    const m2 = await s.req(s.co, { kind: "merge", scope: "full" });
    await s.d.pump();
    // The shared worker's busy slots are not A's free capacity, so only ONE merge takes the runner and the last
    // quick-capable slot A can really use stays open (the old query missed B's job and started both on the runner).
    expect(await s.job(m1.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId });
    expect(await s.job(m2.id)).toMatchObject({ state: "queued" });
    const qc = await s.req(s.co);
    await s.d.pump();
    expect(await s.job(qc.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId });
    expect(await s.job(m2.id)).toMatchObject({ state: "queued" });
  });

  it("BOS-4581 (Jane): with 1 runner slot and a shared 1-slot worker kept full by another company, this company's first merge starts on its idle runner", async () => {
    const s = await setup({ runnerSlots: 1 });
    const other = await s.company("Other");
    const w = await s.worker({ slots: 1, reported: 1, companyIds: [s.co.id, other.id] });
    const [bt] = await s.db.insert(tickets).values({ companyId: other.id, projectId: other.projectId, title: "B1", number: 901 }).returning();
    await s.db.insert(checkJobs).values({
      companyId: other.id,
      projectId: other.projectId,
      ticketId: bt!.id,
      kind: "pre_review",
      scope: "quick",
      commit: "b0",
      tree: "bt0",
      state: "running",
      workerId: w.id,
      startedAt: new Date(),
      lastOutputAt: new Date(),
    });
    const m1 = await s.req(s.co, { kind: "merge", scope: "full" });
    await s.d.pump();
    expect(await s.job(m1.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId, workerId: null });
    // Once this company has a merge running, its second merge waits for a slot that can run it.
    const m2 = await s.req(s.co, { kind: "merge", scope: "full" });
    await s.d.pump();
    expect(await s.job(m2.id)).toMatchObject({ state: "queued" });
  });

  it("BOS-4581 (Rex): a merge held by the kept slot survives a restart (worker offline then reconnected) and starts once a slot frees", async () => {
    const s = await setup({ runnerSlots: 1 });
    const w = await s.worker({ slots: 1, reported: 1 });
    const m1 = await s.req(s.co, { kind: "merge", scope: "full" });
    const m2 = await s.req(s.co, { kind: "merge", scope: "full" });
    await s.d.pump();
    expect(await s.job(m1.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId, workerId: null });
    expect(await s.job(m2.id)).toMatchObject({ state: "queued" });
    const { d: d2, workers: workers2, q: q2 } = s.restart();
    await d2.pump();
    expect(await s.job(m2.id)).toMatchObject({ state: "queued" });
    workers2.connect(w.id, () => true, () => {}, ["check-jobs", BUNDLE_FEATURE]);
    await d2.pump();
    expect(await s.job(m2.id)).toMatchObject({ state: "queued" });
    await q2.complete(m1.id, { commit: m1.commit, exitCode: 0, logTail: "", runnerId: s.co.runnerId });
    await d2.pump();
    expect(await s.job(m2.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId });
    expect(ran(s.toRunner)).toEqual([m1.id, m2.id]);
    expect(s.toWorker).toEqual([]);
  });

  it("sends the worker's per-check caps with the job, and the owner's private-details list only with a merge job", async () => {
    const { db } = await shared;
    const s = await setup({ runnerSlots: 1 });
    s.setRunnerUp(false);
    const workers = s.workers;
    const sent: any[] = [];
    const w = await s.worker({ threads: 3, memoryMb: 7168 });
    // The runner is connected (it packs the worker's code, BOS-1436) but takes no checks itself.
    const d = checkDispatcher(db, {
      send: () => false,
      isConnected: () => true,
      can: () => false,
      scanList: async () => "ip\t192.0.2.77",
      workers: { ...workers, send: (_id, c) => (sent.push(c), true) },
      bundles: { store: { remove: () => {}, sweep: () => [] }, canPack: () => true, pack: async () => ({ sha256: "f".repeat(64), bytes: 1, mainRef: "refs/remotes/origin/main", mainCommit: COMMIT, empty: false }) },
    });
    await s.req(s.co, { kind: "merge", scope: "full" });
    await d.pump();
    await d.settled();
    expect(sent[0]).toMatchObject({ type: "check.run", limits: { threads: 3, memoryMb: 7168 }, scanList: "ip\t192.0.2.77", bundle: { bytes: 1 } });
    w.release();
  });

  it("accepts a result or progress only from the machine the job was sent to", async () => {
    const s = await setup({ runnerSlots: 1 });
    const w = await s.worker();
    const other = await s.worker();
    const onRunner = await s.req(s.co);
    const onWorker = await s.req(s.co);
    await s.d.pump();
    const done = (id: string, commit: string) => ({ jobId: id, commit, exitCode: 0, timedOut: false, tail: "ok" });
    // The runner can't answer for the worker's job, nor another worker, nor a null runner.
    await s.d.onDone(s.co.runnerId, done(onWorker.id, onWorker.commit));
    await s.d.onWorkerDone(other.id, done(onWorker.id, onWorker.commit));
    expect(await s.q.complete(onWorker.id, { runnerId: null, commit: onWorker.commit, exitCode: 0, logTail: "" })).toBeNull();
    expect((await s.job(onWorker.id)).state).toBe("running");
    // The worker can't answer for the runner's job.
    await s.d.onWorkerDone(w.id, done(onRunner.id, onRunner.commit));
    expect((await s.job(onRunner.id)).state).toBe("running");
    // Progress from the wrong machine is ignored too.
    await s.d.onProgress(s.co.runnerId, { jobId: onWorker.id, tail: "from the runner" });
    // (The line it shows is still the dispatcher's own "getting the code" one, BOS-1436.)
    expect((await s.job(onWorker.id)).logTail).toBe("Getting the code to the check worker.");
    await s.d.onWorkerProgress(w.id, { jobId: onWorker.id, tail: "from the worker" });
    expect((await s.job(onWorker.id)).logTail).toBe("from the worker");
    // The right machines answer.
    await s.d.onWorkerDone(w.id, done(onWorker.id, onWorker.commit));
    await s.d.onDone(s.co.runnerId, done(onRunner.id, onRunner.commit));
    expect((await s.job(onWorker.id)).state).toBe("passed");
    expect((await s.job(onRunner.id)).state).toBe("passed");
    expect(s.toWorker.some((x) => x.workerId === w.id && x.command.type === "check.ack" && x.command.jobId === onWorker.id)).toBe(true);
  });

  it("puts a dropped worker's jobs back in line after the grace period, but not if it reconnects in time", async () => {
    const s = await setup({ runnerSlots: 1, graceMs: 40 });
    s.setRunnerUp(false);
    const w = await s.worker();
    const a = await s.req(s.co);
    await s.d.pump();
    expect((await s.job(a.id)).workerId).toBe(w.id);
    // Drops and comes back inside the grace period: the job stays on it.
    w.release();
    s.d.onWorkerGone(w.id);
    const back = s.workers.connect(w.id, () => true, () => {}, ["check-jobs", BUNDLE_FEATURE]);
    await s.d.onWorkerHello(w.id, [a.id]);
    await new Promise((r) => setTimeout(r, 80));
    expect(await s.job(a.id)).toMatchObject({ state: "running", workerId: w.id });
    // Drops for good: back in line with the reason.
    back();
    s.d.onWorkerGone(w.id);
    const end = Date.now() + 2000;
    while ((await s.job(a.id)).state !== "queued" && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    expect(await s.job(a.id)).toMatchObject({ state: "queued", workerId: null, reason: expect.stringMatching(/went offline/) });
  });

  // BOS-1917: a worker may run a full merge check. If it drops mid-check the merge goes back in line, the company runner runs
  // it, and exactly one result counts: a late answer from the dropped worker can't pass it a second time or change it.
  it("a merge check on a worker that drops mid-check is re-run once by the runner, and the late worker result is ignored", async () => {
    const s = await setup({ runnerSlots: 1, graceMs: 30 });
    s.setRunnerUp(false); // the runner has no free slot, so the worker takes the merge (the default policy takes merges)
    const w = await s.worker();
    const m = await s.req(s.co, { kind: "merge", scope: "full" });
    await s.d.pump();
    expect(await s.job(m.id)).toMatchObject({ state: "running", workerId: w.id, runnerId: null, kind: "merge" });
    const done = { jobId: m.id, commit: m.commit, exitCode: 0, timedOut: false, tail: "worker" };
    // The worker drops for good and the runner has room again.
    w.release();
    s.setRunnerUp(true);
    s.d.onWorkerGone(w.id);
    const end = Date.now() + 5000;
    while ((await s.job(m.id)).runnerId === null && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    expect(await s.job(m.id)).toMatchObject({ state: "running", runnerId: s.co.runnerId, workerId: null });
    // Sent to the runner once, and only once to the worker.
    expect(ran(s.toRunner)).toEqual([m.id]);
    expect(ran(s.toWorker)).toEqual([m.id]);
    // The worker's late answer is refused; the runner's counts once; a second answer changes nothing.
    await s.d.onWorkerDone(w.id, done);
    expect((await s.job(m.id)).state).toBe("running");
    await s.d.onDone(s.co.runnerId, { ...done, tail: "runner" });
    const passed = await s.job(m.id);
    expect(passed.state).toBe("passed");
    await s.d.onWorkerDone(w.id, { ...done, exitCode: 1 });
    await s.d.onDone(s.co.runnerId, { ...done, exitCode: 1 });
    expect(await s.job(m.id)).toMatchObject({ state: "passed", endedAt: passed.endedAt });
  });

  it("on hello, re-queues a job the worker lost and stops one it runs that the server didn't give it", async () => {
    const s = await setup({ runnerSlots: 1 });
    s.setRunnerUp(false);
    const w = await s.worker({ slots: 2, reported: 2 });
    const a = await s.req(s.co);
    await s.d.pump();
    const stray = "00000000-0000-4000-8000-000000000001";
    s.toWorker.length = 0;
    await s.d.onWorkerHello(w.id, [stray], new Date(Date.now() + 1000));
    expect(s.toWorker.find((x) => x.command.type === "check.cancel")?.command.jobId).toBe(stray);
    // a was re-queued, then claimed again by the pump at the end of hello.
    expect(s.toWorker.filter((x) => x.command.type === "check.run").map((x) => x.command.jobId)).toEqual([a.id]);
  });

  it("on hello, keeps a job sent after the hello arrived (a pump between connect and the re-sync), so it doesn't run twice", async () => {
    const s = await setup({ runnerSlots: 1 });
    s.setRunnerUp(false);
    const helloAt = new Date(Date.now() - 1000); // the hello came in before the pump below sent the job
    const w = await s.worker();
    const a = await s.req(s.co);
    await s.d.pump();
    expect(ran(s.toWorker)).toEqual([a.id]);
    await s.d.onWorkerHello(w.id, [], helloAt);
    expect(await s.job(a.id)).toMatchObject({ state: "running", workerId: w.id });
    expect(ran(s.toWorker)).toEqual([a.id]);
  });

  it("a second connection with the same worker token closes the first, and the first going doesn't drop the second", async () => {
    const s = await setup();
    const w = await s.worker();
    const second = s.workers.connect(w.id, () => true, () => {}, ["check-jobs", BUNDLE_FEATURE]);
    expect(s.closed).toEqual([{ workerId: w.id, code: WORKER_REPLACED_CLOSE }]);
    w.release(); // the first socket's close handler
    expect(s.workers.isConnected(w.id)).toBe(true);
    second();
    expect(s.workers.isConnected(w.id)).toBe(false);
  });

  it("turning a worker off puts its jobs back in line at once and stops them on it", async () => {
    const s = await setup({ runnerSlots: 1 });
    s.setRunnerUp(false);
    const w = await s.worker();
    const a = await s.req(s.co);
    await s.d.pump();
    await s.workers.update(w.id, { enabled: false });
    const back = await s.d.onWorkerOff(w.id, "turned off");
    expect(back.map((j) => j.id)).toEqual([a.id]);
    expect(await s.job(a.id)).toMatchObject({ state: "queued", workerId: null, reason: "turned off" });
    expect(s.toWorker.some((x) => x.command.type === "check.cancel" && x.command.jobId === a.id)).toBe(true);
  });

  it("stops a stuck or cancelled job on the worker that runs it, not on the runner", async () => {
    const s = await setup({ runnerSlots: 1 });
    s.setRunnerUp(false);
    await s.worker();
    const a = await s.req(s.co);
    await s.d.pump();
    s.setRunnerUp(true);
    s.toRunner.length = 0;
    await s.d.cancel(a.id, "owner cancelled");
    expect(s.toWorker.some((x) => x.command.type === "check.cancel" && x.command.jobId === a.id)).toBe(true);
    expect(s.toRunner.some((x) => x.command.type === "check.cancel")).toBe(false);
  });

  it("names the worker where a check runs in the queue list", async () => {
    const s = await setup({ runnerSlots: 1 });
    const w = await s.worker();
    const name = (await s.workers.get(w.id))!.name;
    const a = await s.req(s.co);
    const b = await s.req(s.co);
    await s.d.pump();
    const view = await s.q.list(s.co.id, new Date(), await s.d.capacity(s.co.id));
    expect(view.slots).toBe(2);
    expect(view.rows.find((r) => r.id === a.id)!.ranOn).toBe("company runner");
    expect(view.rows.find((r) => r.id === b.id)!.ranOn).toBe(name);
  });

  it("keeps only the token's hash, and a runner's token never authenticates as a worker", async () => {
    const s = await setup();
    const w = await s.worker();
    const row = (await s.db.select().from(checkWorkers).where(eq(checkWorkers.id, w.id)))[0]!;
    expect(row.tokenHash).toBe(hashToken(w.token));
    expect(JSON.stringify(row)).not.toContain(w.token);
    expect((await s.workers.authenticate(w.token))?.id).toBe(w.id);
    expect(await s.workers.authenticate(undefined)).toBeNull();
    const runnerHash = (await s.db.select({ h: runners.tokenHash }).from(runners).where(eq(runners.id, s.co.runnerId)))[0]!.h;
    expect(await s.workers.authenticate(runnerHash)).toBeNull();
  });

  it("refuses slots or caps out of range", async () => {
    const s = await setup();
    const base = { name: "W", companyIds: [], checkThreads: null, checkMemoryMb: null, enabled: true };
    await expect(s.workers.register({ ...base, slots: 0 })).rejects.toThrow(/Slots/);
    await expect(s.workers.register({ ...base, slots: 1, checkThreads: 0 })).rejects.toThrow(/threads/);
    await expect(s.workers.register({ ...base, slots: 1, checkMemoryMb: 10 })).rejects.toThrow(/Memory/);
  });
});

describe("check workers: memory the machine reports (BOS-2217)", () => {
  const add = async (s: Awaited<ReturnType<typeof setup>>, o: { slots: number; memoryMb: number | null; reported?: number }) => {
    const { worker } = await s.workers.register({ name: `W${Math.random()}`, companyIds: [s.co.id], slots: o.slots, checkThreads: null, checkMemoryMb: o.memoryMb, enabled: true });
    await s.workers.touch(worker.id, { imageCommit: COMMIT, imageVersion: "1", checkSlots: o.slots, memoryMb: o.reported, features: ["check-jobs", BUNDLE_FEATURE] });
    return worker.id;
  };

  it("warns on 2 checks at once × 12,544 MB for a worker that reports 8 GB, and names a fix", async () => {
    const s = await setup();
    const id = await add(s, { slots: 2, memoryMb: 12_544, reported: 8192 });
    const row = (await s.workers.list()).find((w) => w.id === id)!;
    expect(row.reportedMemoryMb).toBe(8192);
    expect(row.memoryWarning).toMatch(/2 checks at once/);
    expect(row.memoryWarning).toMatch(/24\.5 GB/);
    expect(row.memoryWarning).toMatch(/8 GB/);
    expect(row.memoryWarning).toMatch(/lower/);
  });

  it("says nothing when it fits, when the machine has not reported, or when the memory per check is unset and the real peak fits", async () => {
    const s = await setup();
    const fits = await add(s, { slots: 2, memoryMb: 4096, reported: 8192 });
    const silent = await add(s, { slots: 2, memoryMb: 12_544 });
    const unset = await add(s, { slots: 2, memoryMb: null, reported: 16_384 });
    const unsetTight = await add(s, { slots: 2, memoryMb: null, reported: 8192 });
    const list = await s.workers.list();
    const w = (id: string) => list.find((x) => x.id === id)!;
    expect(w(fits).memoryWarning).toBeNull();
    expect(w(silent).memoryWarning).toBeNull();
    expect(w(unset).memoryWarning).toBeNull();
    expect(w(unsetTight).memoryWarning).toMatch(/lower the checks at once to 1/);
  });

  it("uses the checks the worker will really run (its own slot count lowers the owner's)", async () => {
    const s = await setup();
    const { worker } = await s.workers.register({ name: "W", companyIds: [s.co.id], slots: 4, checkThreads: null, checkMemoryMb: 6144, enabled: true });
    await s.workers.touch(worker.id, { imageCommit: COMMIT, imageVersion: "1", checkSlots: 1, memoryMb: 8192, features: ["check-jobs", BUNDLE_FEATURE] });
    expect((await s.workers.list()).find((x) => x.id === worker.id)!.memoryWarning).toBeNull();
  });
});

// BOS-2352: the two helpers the worker list is built from, tested on their own rather than through the service.
describe("workerLimit and workerMemoryWarning (BOS-2352)", () => {
  const w = (slots: number, reportedSlots: number | null) => ({ slots, reportedSlots });

  it("takes the owner's slots unless the worker reports fewer, and never fewer than one", () => {
    expect(workerLimit(w(4, null))).toBe(4);
    expect(workerLimit(w(4, 2))).toBe(2);
    expect(workerLimit(w(2, 4))).toBe(2);
    expect(workerLimit(w(1, 0))).toBe(1);
    expect(workerLimit(w(0, null))).toBe(1);
  });

  it("never goes above the server's check-slot cap", () => {
    expect(workerLimit(w(100, null))).toBe(MAX_CHECK_SLOTS);
    expect(workerLimit(w(100, 100))).toBe(MAX_CHECK_SLOTS);
  });

  it("passes the lowered slot count and the memory figures to the shared warning", () => {
    const warning = (slots: number, reportedSlots: number | null, checkMemoryMb: number | null, reportedMemoryMb: number | null) =>
      workerMemoryWarning({ slots, reportedSlots, checkMemoryMb, reportedMemoryMb });
    // 4 owner slots lowered to the 1 the worker reports: 6 GB of checks fit in the 8 GB it has.
    expect(warning(4, 1, 6144, 8192)).toBeNull();
    // 2 × 12,544 MB is more than the 8 GB it reports; the text names the figures and a way out.
    expect(warning(2, null, 12_544, 8192)).toMatch(/2 checks at once.*24\.5 GB.*8 GB.*lower/);
    // The cap counts too: 100 slots become 8, and 8 × 4 GB does not fit in 8 GB.
    expect(warning(100, null, 4096, 8192)).toMatch(/8 checks at once/);
    // Unset memory per check falls back to the shared real peak (5 GB), not zero.
    expect(warning(2, null, null, 8192)).toMatch(/10 GB/);
    // Nothing to compare against, or it fits: silent.
    expect(warning(4, null, 4096, null)).toBeNull();
    expect(warning(2, null, 4096, 8192)).toBeNull();
  });
});
