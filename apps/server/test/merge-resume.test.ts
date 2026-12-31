// DR-026 (BOS-539): a server that takes charge restarts approved, unmerged merges at once; a demoted copy stops its merges quietly.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, companies, decisions, reviewRequests, runners, settings, tickets } from "../src/db/schema.js";
import { createLeader } from "../src/leader.js";
import { lineEvent, recordTakeover, takeoverCause } from "../src/services/merge-line.js";
import { MAINTENANCE_KEY } from "../src/services/maintenance.js";
import { trainFor } from "../src/services/merge-train.js";
import { mergeQueueService, RESTART_CAP_STUCK_GRACE_MS } from "../src/services/merge-queue.js";
import { setInfraRetryBase } from "../src/services/review.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const DIFF = { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/x b/x", truncated: false };
const never = new Promise<void>(() => {});
const MIN = 60_000;

async function setup(sweepLimits?: { resumeRestartsAtOnce: number; restartCapMaxHoldMs?: number }) {
  setInfraRetryBase(1);
  const { db, close } = await openPglite();
  const lead = { on: true };
  const leader = { ...createLeader(), isLeader: () => lead.on };
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", leader, ...(sweepLimits ? { sweepLimits } : {}) });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
  const sent: RunnerCommand[] = [];
  const behave = { merge: () => Promise.resolve() as Promise<void> };
  const connect = () =>
    built.runners.connect(reg.runnerId, (c) => {
      sent.push(c);
      const requestId = (c as { requestId: string }).requestId;
      const ok = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId, ok: true, data }));
      if (c.type === "workspace.diff") ok(DIFF);
      if (c.type === "workspace.carried") ok({ carried: [] });
      if (c.type === "workspace.migrations") ok({ needed: false, reason: "none" });
      if (c.type === "workspace.verify") ok({ ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 1 });
      if (c.type === "workspace.merge") void behave.merge().then(() => ok({ status: "merged", commit: "c".repeat(40) }));
      return true;
    }, ["carried-check"]);
  /** A ticket in review whose only review passed `agoMs` ago. */
  const approved = async (agoMs: number, fields: Record<string, unknown> = {}) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id, ...fields })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}`, systemState: "review", ...(fields.urgent ? { urgent: true } : {}) }).where(eq(tickets.id, t.id));
    await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: worker.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - agoMs) });
    return t;
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  return { db, built, company, project, lead, req, sent, behave, connect, approved, row };
}

describe("a server that takes charge keeps live merge checks and caps the restarts (BOS-1371)", () => {
  const TIMEOUT = 30_000;
  /** Two merge-command phases the runner saw, in order. */
  const phases = (c: Awaited<ReturnType<typeof setup>>) => c.sent.filter((x) => x.type === "workspace.merge").map((x) => (x as { phase?: string }).phase);

  it("restarts none whose check job is alive: no prepare, no new job, and each lands on its own job's commit and tree", async () => {
    // A cap of 1 would hold back all but one restart; adopted merges are not restarts, so all three go on.
    const c = await setup({ resumeRestartsAtOnce: 1 });
    c.connect();
    await c.req("PATCH", `/api/projects/${c.project.id}`, { verifyCommand: "pnpm test" });
    const tickets3= [await c.approved(10 * MIN), await c.approved(9 * MIN), await c.approved(8 * MIN)];
    const jobs = [];
    for (const [i, t] of tickets3.entries()) {
      const [j] = await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: c.project.id, ticketId: t.id, kind: "merge", scope: "full", commit: String(i + 1).repeat(40), tree: String(i + 4).repeat(40), mergeBase: i === 2 ? "a".repeat(40) : null, mergeBaseTree: i === 2 ? "tree-base" : null, command: "pnpm test", state: i === 0 ? "queued" : "running", startedAt: i === 0 ? null : new Date() }).returning();
      jobs.push(j!);
    }
    expect(await c.built.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 3, waiting: 0 });
    // The checks are still running: nothing was asked of the runner's merge, and no job was added.
    await new Promise((r) => setTimeout(r, 300));
    expect(phases(c)).toEqual([]);
    expect(await c.db.select().from(checkJobs)).toHaveLength(3);
    for (const j of jobs) await c.db.update(checkJobs).set({ state: "passed", exitCode: 0, endedAt: new Date() }).where(eq(checkJobs.id, j.id));
    await vi.waitFor(async () => expect((await Promise.all(tickets3.map((t) => c.row(t.id)))).map((r) => r.systemState)).toEqual(["done", "done", "done"]), { timeout: 20_000 });
    // Only "finish", each with the passed job's exact commit and tree: nothing lands without a full check of what is pushed.
    const finishes = c.sent.filter((x) => x.type === "workspace.merge") as unknown as { ticketId: string; phase: string; commit: string; tree: string }[];
    expect(finishes.map((f) => f.phase)).toEqual(["finish", "finish", "finish"]);
    for (const [i, t] of tickets3.entries()) expect(finishes.find((f) => f.ticketId === t.id)).toMatchObject({ commit: jobs[i]!.commit, tree: jobs[i]!.tree });
    expect(await c.db.select().from(checkJobs)).toHaveLength(3);
  }, TIMEOUT);

  it("a merge whose job already passed is not adopted: it prepares again, which reuses that pass when the tree is the same", async () => {
    const c = await setup();
    c.connect();
    await c.req("PATCH", `/api/projects/${c.project.id}`, { verifyCommand: "pnpm test" });
    const t = await c.approved(10 * MIN);
    const [job] = await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: c.project.id, ticketId: t.id, kind: "merge", scope: "full", commit: "1".repeat(40), tree: "2".repeat(40), command: "pnpm test", state: "passed", exitCode: 0, endedAt: new Date() }).returning();
    // The job is passed, so it is not "alive": it restarts normally and reuses the passed job when prepare gives its tree.
    expect(job).toBeTruthy();
    expect(await c.built.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 1, waiting: 0 });
    await vi.waitFor(() => expect(phases(c)[0]).toBe("prepare"), { timeout: 10_000 });
  }, TIMEOUT);

  it("restarts a merge whose job died exactly once, even when the pass asks again", async () => {
    const c = await setup();
    c.connect();
    const t = await c.approved(10 * MIN);
    await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: c.project.id, ticketId: t.id, kind: "merge", scope: "full", commit: "1".repeat(40), tree: "2".repeat(40), command: "pnpm test", state: "stuck", reason: "The runner went away.", endedAt: new Date() });
    const promoted = new Date();
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 0 });
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 0 });
    expect(c.sent.filter((x) => x.type === "workspace.merge")).toHaveLength(1);
  }, TIMEOUT);

  it("starts at most the cap of merges from scratch per promotion, the rest as those finish, in priority order", async () => {
    const c = await setup({ resumeRestartsAtOnce: 2 });
    c.connect();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    c.behave.merge = () => gate;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await c.approved((30 - i) * MIN)).id);
    const promoted = new Date();
    const order: string[] = [];
    const real = c.built.review.startLanding.bind(c.built.review);
    vi.spyOn(c.built.review, "startLanding").mockImplementation(async (id, ...rest) => (order.push(id), real(id, ...rest)));
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 2, waiting: 3, capped: 3 });
    // Asked again while the first two still run: nothing new starts.
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 3, capped: 3 });
    release();
    await vi.waitFor(async () => expect((await c.row(ids[0]!)).systemState).toBe("done"));
    await vi.waitFor(async () => expect((await c.row(ids[1]!)).systemState).toBe("done"));
    // The 10 s loop in main.ts, run by hand: each pass starts what the cap now allows, until every merge has landed.
    await vi.waitFor(async () => {
      await c.built.sweeps.resumeMergesOnPromotion(promoted);
      expect((await Promise.all(ids.map((id) => c.row(id)))).map((r) => r.systemState)).toEqual(ids.map(() => "done"));
    }, { timeout: 20_000, interval: 200 });
    expect(order).toEqual(ids);
  }, TIMEOUT);

  it("a restarted merge whose check has passed no longer holds a place under the cap, and the held ones say why (BOS-3950)", async () => {
    const c = await setup({ resumeRestartsAtOnce: 2 });
    c.connect();
    // The merges stay "running" (stuck at the runner's merge step), like a landing that waits for GitHub CI: no job finishes in this test.
    c.behave.merge = () => new Promise<void>(() => {});
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await c.approved((30 - i) * MIN)).id);
    const promoted = new Date();
    const spy = vi.spyOn(c.built.review, "startLanding");
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 2, waiting: 3, capped: 3 });
    // The Merges tab names the cap, not "next in line for a check · A slot is free".
    const held = (await c.built.mergeQueue.get(c.company.id)).waiting.find((w) => w.ticketId === ids[2]);
    expect(held?.label).toMatch(/restart after the server update/);
    expect(held?.label).not.toMatch(/next in line/);
    // Both running merges still hold their place: asked again with no check passed, nothing new starts.
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 3, capped: 3 });
    // A check that passed in an earlier attempt (before the restart) does not free a place.
    const row = await c.row(ids[0]!);
    const t = (id: string) => ({ id, companyId: row.companyId });
    await lineEvent(c.db, t(ids[0]!), { event: "check_ended", check: "q", way: "queue", passed: true }, new Date(Date.now() - 60 * MIN));
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 3, capped: 3 });
    // The first two pass their check and now only wait for GitHub CI: the next two start, without waiting for CI to end.
    for (const id of ids.slice(0, 2)) await lineEvent(c.db, t(id), { event: "check_ended", check: "q", way: "queue", passed: true });
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 2, waiting: 1, capped: 1 });
    // The two that passed are still running: they were not started a second time.
    expect(spy).toHaveBeenCalledTimes(4);
    // The fifth starts as soon as one more has passed its check.
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 1, capped: 1 });
    for (const id of ids.slice(2, 4)) await lineEvent(c.db, t(id), { event: "check_ended", check: "q", way: "queue", passed: true });
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 0 });
  }, TIMEOUT);

  it("a restarted merge waiting for a merge-train seat, or landed on another ticket's GitHub pass, frees its place (BOS-4010)", async () => {
    // 8 Dec: restarted merges sat 2 to 2.5 hours waiting for a train seat, each holding one of the 4 places, so the held ones
    // waited over 5 hours while later approvals joined the train past them.
    const c = await setup({ resumeRestartsAtOnce: 2 });
    c.connect();
    c.behave.merge = () => new Promise<void>(() => {});
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await c.approved((30 - i) * MIN)).id);
    const promoted = new Date();
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 2, waiting: 2, capped: 2 });
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 2, capped: 2 });
    // The first restarted merge now waits for a seat in a full train (no seats free): it holds no check slot, so the next one starts.
    trainFor(c.project.id, 0).train.join(ids[0]!, { priority: 1, place: Date.now() });
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 1, capped: 1 });
    // The second had its check restacked and landed on the GitHub pass of a ticket behind it: no passed check_ended row, but done.
    const row = await c.row(ids[1]!);
    await lineEvent(c.db, { id: ids[1]!, companyId: row.companyId }, { event: "check_ended", check: "q", way: "queue", passed: null });
    await lineEvent(c.db, { id: ids[1]!, companyId: row.companyId }, { event: "ci_covered", by: ids[2]!, commit: "d".repeat(40) });
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 0 });
    trainFor(c.project.id, 0).train.leave(ids[0]!);
  }, TIMEOUT);

  it("a merge the cap holds past its limit starts anyway and raises one restart-cap-held fault card (BOS-4010)", async () => {
    // A limit of 1 ms stands in for the hour: the first pass holds the second merge, the next pass finds it over the limit.
    const c = await setup({ resumeRestartsAtOnce: 1, restartCapMaxHoldMs: 1 });
    c.connect();
    c.behave.merge = () => new Promise<void>(() => {});
    const first = await c.approved(30 * MIN);
    const second = await c.approved(29 * MIN, { title: "Held by the restart cap" });
    const promoted = new Date();
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 1, capped: 1 });
    const held = (await c.built.mergeQueue.get(c.company.id)).waiting.find((w) => w.ticketId === second.id);
    expect(held?.label).toMatch(/restart after the server update/);
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 1, waiting: 0 });
    const cards = await c.db.select().from(decisions).where(eq(decisions.status, "open"));
    const fault = cards.filter((d) => (d.context as { fault?: { kind?: string } }).fault?.kind === "restart-cap-held");
    expect(fault).toHaveLength(1);
    // The card names the merge that was held.
    expect(fault[0]!.question).toContain(`"Held by the restart cap" waited`);
    expect(fault[0]!.question).toContain("to restart after the server took charge");
    expect(cards.some((d) => d.dedupeKey === `merge-stuck:${first.id}`)).toBe(false);
  }, TIMEOUT);

  it("the Merges tab says a held merge is stuck only past the cap's own limit plus the grace, read from one value (BOS-4010)", async () => {
    const c = await setup({ resumeRestartsAtOnce: 1, restartCapMaxHoldMs: 60 * MIN });
    c.connect();
    c.behave.merge = () => new Promise<void>(() => {});
    await c.approved(30 * MIN);
    const held = await c.approved(29 * MIN);
    expect(await c.built.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 1, waiting: 1, capped: 1 });
    // The tab reads the sweep's own limit: there is no second hour to drift from it.
    const cap = c.built.sweeps.heldByRestartCapSince(held.id)!;
    expect(cap.limitMs).toBe(c.built.sweeps.limits.restartCapMaxHoldMs);
    let clock = cap.since;
    const tab = mergeQueueService(c.db, { runningMerges: () => c.built.review.runningMerges(), limit: async () => 1, restartCapHeld: (id) => c.built.sweeps.heldByRestartCapSince(id), now: () => new Date(clock) });
    const row = async () => (await tab.get(c.company.id)).waiting.find((w) => w.ticketId === held.id)!;
    for (const at of [0, 60 * MIN, 60 * MIN + RESTART_CAP_STUCK_GRACE_MS]) {
      clock = cap.since + at;
      expect(await row()).toMatchObject({ state: "waiting_for_slot", stuck: false, next: "Boss Man starts it by itself; nothing to do." });
    }
    clock = cap.since + 60 * MIN + RESTART_CAP_STUCK_GRACE_MS + 1;
    const late = await row();
    expect(late).toMatchObject({ state: "waiting_for_slot", stuck: true });
    expect(late.next).toMatch(/past the restart limit's hour and did not start by itself/);
  }, TIMEOUT);

  it("the stuck-merge sweep does not restart the merges the cap is holding back", async () => {
    const c = await setup({ resumeRestartsAtOnce: 1 });
    c.connect();
    let release!: () => void;
    c.behave.merge = () => new Promise<void>((r) => (release = r));
    // Approved far longer ago than the sweep's quiet time, so it would retry each of them.
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await c.approved((300 - i) * MIN)).id);
    const spy = vi.spyOn(c.built.review, "startLanding");
    expect(await c.built.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 1, waiting: 2, capped: 2 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await c.built.sweeps.run()).toMatchObject({ unmergedApprovals: 0 });
    await new Promise((r) => setTimeout(r, 300));
    expect(spy).toHaveBeenCalledTimes(1);
    // Once the resume loop gives up, the held merges go back to the stuck sweep (it retries each once).
    c.built.sweeps.releaseHeldMerges();
    expect(await c.built.sweeps.run()).toMatchObject({ unmergedApprovals: 2 });
    release();
  }, TIMEOUT);
});

describe("a server that takes charge restarts approved merges (DR-026)", () => {
  it("starts a ticket approved 5 minutes ago at once, and leaves a ticket line, not a card", async () => {
    const c = await setup();
    c.connect();
    const t = await c.approved(5 * MIN);
    // The 66-minute sweep leaves it alone...
    expect(await c.built.sweeps.run()).toMatchObject({ unmergedApprovals: 0 });
    // ...but the pass on promotion starts it.
    expect(await c.built.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 1, waiting: 0 });
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    const lines = await c.db.select().from(activity).where(eq(activity.ticketId, t.id));
    expect(lines.some((l) => l.summary.includes("The server restarted during this merge, so it was started again"))).toBe(true);
    expect(await c.db.select().from(decisions)).toHaveLength(0);
  });

  it("writes exactly one company-level takeover row per promotion, whether no merge or several are waiting (BOS-1399)", async () => {
    const c = await setup();
    const takeovers = async () => (await c.db.select().from(activity).where(eq(activity.kind, "merge_line"))).filter((r) => (r.detail as { event: string }).event === "takeover");
    const commit = "c".repeat(40);
    // Nothing waiting: still one row, with no ticket.
    await recordTakeover(c.db, { cause: "deploy", commit });
    let rows = await takeovers();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ticketId).toBeNull();
    expect(rows[0]!.detail).toMatchObject({ event: "takeover", by: "deploy", commit });
    // Three approved tickets waiting: the next promotion still adds only one row, and resuming adds none.
    await c.approved(5 * MIN);
    await c.approved(6 * MIN);
    await c.approved(7 * MIN);
    await recordTakeover(c.db, { cause: "standby_promotion", commit });
    await c.built.sweeps.resumeMergesOnPromotion(new Date());
    rows = await takeovers();
    expect(rows.map((r) => (r.detail as { by: string }).by).sort()).toEqual(["deploy", "standby_promotion"]);
    expect(rows.every((r) => r.ticketId === null)).toBe(true);
  });

  it("works out the cause: switch, standby promotion, deploy (new commit) or restart (same commit)", async () => {
    const { db, close } = await openPglite();
    ctx = { close };
    expect(await takeoverCause(db, { first: true, signalled: false, commit: "aaa" })).toBe("restart"); // nothing known before
    expect(await takeoverCause(db, { first: true, signalled: false, commit: "aaa" })).toBe("restart"); // same commit
    expect(await takeoverCause(db, { first: true, signalled: false, commit: "bbb" })).toBe("deploy");
    expect(await takeoverCause(db, { first: true, signalled: true, commit: "ccc" })).toBe("deployer_switch");
    expect(await takeoverCause(db, { first: false, signalled: false, commit: "ccc" })).toBe("standby_promotion");
  });

  it("starts the urgent ticket first, then the rest by approval time", async () => {
    const c = await setup();
    c.connect();
    const older = await c.approved(30 * MIN);
    const newer = await c.approved(5 * MIN);
    const urgent = await c.approved(2 * MIN, { urgent: true });
    const order: string[] = [];
    const real = c.built.review.startLanding.bind(c.built.review);
    vi.spyOn(c.built.review, "startLanding").mockImplementation(async (id, ...rest) => (order.push(id), real(id, ...rest)));
    await c.built.sweeps.resumeMergesOnPromotion(new Date());
    expect(order).toEqual([urgent.id, older.id, newer.id]);
  });

  it("waits while the update hold is on, then starts both", async () => {
    const c = await setup();
    c.connect();
    const a = await c.approved(10 * MIN);
    const b = await c.approved(5 * MIN);
    const hold = { reason: "update pending", since: new Date().toISOString(), deadline: new Date(Date.now() + 60 * MIN).toISOString(), minutes: 60 };
    await c.db.insert(settings).values({ key: MAINTENANCE_KEY, value: hold });
    const promoted = new Date();
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 1 });
    expect(c.sent.filter((x) => x.type === "workspace.merge")).toHaveLength(0);
    await c.db.delete(settings).where(eq(settings.key, MAINTENANCE_KEY));
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 2, waiting: 0 });
    await vi.waitFor(async () => expect([(await c.row(a.id)).systemState, (await c.row(b.id)).systemState]).toEqual(["done", "done"]));
  });

  it("waits for the company's runner to connect, and skips what must not start", async () => {
    const c = await setup();
    const t = await c.approved(5 * MIN);
    expect(await c.built.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 0, waiting: 1 });
    c.connect();
    // An approval made after this server took charge is the live merge path's, not the resume pass's.
    const promoted = new Date(Date.now() - 10 * MIN);
    expect(await c.built.sweeps.resumeMergesOnPromotion(promoted)).toEqual({ started: 0, waiting: 0 });
    // An open merge-stuck card, and a paused company, keep a ticket out.
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "q", options: ["Run the check again"], recommendedOption: "Run the check again", tier: "owner", status: "open", dedupeKey: `merge-stuck:${t.id}`, context: { type: "check_stuck", ticketId: t.id } });
    expect(await c.built.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 0, waiting: 0 });
    await c.db.delete(decisions).where(eq(decisions.dedupeKey, `merge-stuck:${t.id}`));
    await c.db.update(companies).set({ paused: true }).where(eq(companies.id, c.company.id));
    expect(await c.built.sweeps.resumeMergesOnPromotion(new Date())).toEqual({ started: 0, waiting: 0 });
    expect(c.sent.filter((x) => x.type === "workspace.merge")).toHaveLength(0);
  });
});

describe("a demoted copy stops its merges quietly (DR-026)", () => {
  it("records the hand-over, retries nothing and raises no card when the runner goes under a merge", async () => {
    const c = await setup();
    c.behave.merge = () => never;
    const drop = c.connect();
    const t = await c.approved(MIN);
    const landed = c.built.review.landVisible(t.id, "the owner");
    await vi.waitFor(() => expect(c.sent.filter((x) => x.type === "workspace.merge")).toHaveLength(1));
    // The hand-over: this copy is no longer in charge, and its runner socket closes.
    c.lead.on = false;
    drop();
    const r = await landed;
    expect(r.outcome).toBe("check_stuck");
    expect((await c.row(t.id)).systemState).toBe("review");
    expect(c.sent.filter((x) => x.type === "workspace.merge")).toHaveLength(1);
    expect(await c.db.select().from(decisions).where(and(eq(decisions.status, "open")))).toHaveLength(0);
    const lines = await c.db.select().from(activity).where(eq(activity.ticketId, t.id));
    expect(lines.some((l) => l.summary.includes("cut off by the hand-over"))).toBe(true);
  });
});
