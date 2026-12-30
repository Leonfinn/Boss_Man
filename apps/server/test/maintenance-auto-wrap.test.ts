// BOS-2786: a runner update queued behind a server update's trial gets Boss Man's own wrap-up, so the host is quiet when
// the trial ends without the owner pressing "Ask agents to wrap up". It is the owner's wrap-up (same hold, tie and ends),
// started by Boss Man: new checks are held from the press, running agents are asked to finish (and new runs held from
// then: BOS-3963) AUTO_WRAPUP_TELL_LEAD_MIN before the trial ends, and it lifts by itself when the update is in, fails,
// is cancelled or the trial is switched back.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, decisions, notifications, projects, runners, runs, settings, tickets, wakes } from "../src/db/schema.js";
import { AUTO_WRAP_EVERY_MS, getHold, WRAP_UP_ASKED, WRAP_UP_AUTO, WRAPUP_HOLD_REASON } from "../src/services/maintenance.js";
import { updateHoldHistory } from "../src/services/update-hold-history.js";
import { activeWaits, AUTO_WRAPUP_QUEUED_GRACE_MIN, AUTO_WRAPUP_TELL_LEAD_MIN } from "../src/services/update-waits.js";

const MIN = 60_000;
const KEY = "k".repeat(43);
const ID = "11111111-2222-4333-8444-555555555555";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  if (ctx) await rm(ctx.dir, { recursive: true, force: true });
  ctx = undefined;
});

async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), "bm-autowrap-"));
  await mkdir(path.join(dir, "inbox"));
  await mkdir(path.join(dir, "outbox"));
  await writeFile(path.join(dir, "key"), `${KEY}\n`);
  const { db, close } = await openPglite();
  let offset = 0;
  const clock = () => new Date(Date.now() + offset);
  // No launcher: the swap finishes on the pass after the drain takes over (nothing to recreate).
  const appOpts = { db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: clock, deployerDir: dir, drainReconnectMs: 1000 };
  const built = await buildApp(appOpts);
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const commands: Array<Extract<RunnerCommand, { type: "run.start" }>> = [];
  const messages: Array<Extract<RunnerCommand, { type: "run.message" }>> = [];
  const { company: co, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const reg = (await req("POST", `/api/companies/${co.id}/runner`)).json() as { runnerId: string };
  const [row] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const hook = (cmd: RunnerCommand) => {
    if (cmd.type === "run.start") commands.push(cmd);
    if (cmd.type === "run.message") messages.push(cmd);
    return true;
  };
  built.runners.connect(reg.runnerId, hook, ["check-jobs", "merge-base"]);
  /** A server restart: this app closes and a new one starts on the same database and clock; the runner connects again. */
  let current = built;
  const restart = async () => {
    await current.app.close();
    current = await buildApp(appOpts);
    current.runners.connect(reg.runnerId, hook, ["check-jobs", "merge-base"]);
    return current;
  };
  let seq = 0;
  const endRun = (runId: string) => built.runners.ingest(row!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.ended", runId, stopReason: "end_turn", error: null } });
  const ticket = async (number: number, o: Partial<typeof tickets.$inferInsert> = {}) => {
    const [p] = await db.insert(projects).values({ companyId: co.id, name: `P${number}` }).returning();
    const [t] = await db.insert(tickets).values({ companyId: co.id, projectId: p!.id, title: `T${number}`, number, systemState: "ready", assigneeAgentId: ceo.id, ...o }).returning();
    return t!.id;
  };
  /** A second agent, so a run can start while the CEO's is still going. */
  const worker = async (name: string) => (await db.insert(agents).values({ companyId: co.id, name, role: "worker", agentKind: "claude" } as never).returning())[0]!.id;
  const advance = (ms: number) => (offset += ms);
  const maint = () => req("GET", "/api/maintenance").then((r) => r.json());
  const put = (key: string, value: unknown) => db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  /** The server update went live and is on its trial until `trialEnd` (the deploy wait's window phase). */
  const onTrial = (trialEnd: Date) =>
    put("deploy_wait", { decisionId: ID, commit: "b".repeat(40), fromCommit: "a".repeat(40), approvedAt: new Date(clock().getTime() - 5 * MIN).toISOString(), phase: "window", windowUntil: trialEnd.toISOString(), deadline: trialEnd.toISOString(), minutes: 30, origin: "approve" });
  /** The owner's Build and update runners press, queued behind the trial (BOS-1086). */
  const queueRunner = (trialEnd: Date) => put("self_deploy_runner_due", { commit: "b".repeat(40), fromCommit: "a".repeat(40), after: trialEnd.toISOString(), offer: true, pressed: clock().toISOString() });
  const report = (s: { id: string; target: string; result: string; message?: string; replayed?: string }) =>
    writeFile(path.join(dir, "outbox", "status.json"), JSON.stringify({ ...s, message: s.message ?? "", from_commit: "a".repeat(40), to_commit: "b".repeat(40), started: clock().toISOString(), ended: s.result === "running" ? "" : clock().toISOString() }));
  const replayedFile = (s: { id: string; target: string; result: string; message?: string; replayed?: string }) =>
    writeFile(path.join(dir, "outbox", "replayed.json"), JSON.stringify({ ...s, message: s.message ?? "", from_commit: "a".repeat(40), to_commit: "b".repeat(40), started: clock().toISOString(), ended: clock().toISOString() }));
  const drainFile = (reason?: string) => writeFile(path.join(dir, "inbox", "drain.json"), JSON.stringify({ by: "update-runner.sh", ...(reason ? { reason } : {}) }));
  /** A drain pass after the auto-wrap read interval, so the chain is read on it. */
  const pass = async () => {
    advance(AUTO_WRAP_EVERY_MS);
    await built.maintenance.step();
  };
  /** The merge order that blocked the runner update on 24 Dec: the live commit is an earlier merge than a runner-update fix. */
  const runnerFixMerged = async (number: number, liveCommit: string, fixCommit: string) => {
    await db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co.id));
    const [p] = await db.insert(projects).values({ companyId: co.id, name: "Development" }).returning();
    await db.insert(tickets).values({ companyId: co.id, projectId: p!.id, title: "Earlier merge", number: number - 1, mergeCommit: liveCommit, mergedAt: new Date(clock().getTime() - MIN) });
    await db.insert(tickets).values({ companyId: co.id, projectId: p!.id, title: "Fix update-runner.sh", number, mergeCommit: fixCommit, mergedAt: clock(), touchesRunnerUpdate: true });
    await put(`live_release:${co.id}`, { old: liveCommit, new: liveCommit });
  };
  return { ...built, db, close, dir, req, co, ceo, commands, messages, endRun, ticket, worker, advance, maint, put, onTrial, queueRunner, report, replayedFile, drainFile, pass, restart, runnerFixMerged, now: clock };
}

describe("Boss Man's own wrap-up for a runner update queued behind a trial (BOS-2786)", () => {
  it("queued during the trial: new runs start until the lead time, then running agents are asked to finish and new work is held, and the swap takes it over at the trial's end", async () => {
    const c = (ctx = await setup());
    // An agent is working when the server update goes on trial.
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "woken by owner" });
    await c.scheduler.tick();
    expect(c.commands).toHaveLength(1);
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    const h = await getHold(c.db);
    expect(h).toMatchObject({ kind: "wrapup", forUpdate: "runner", auto: { startsAt: trialEnd.toISOString(), tellAt: new Date(trialEnd.getTime() - AUTO_WRAPUP_TELL_LEAD_MIN * MIN).toISOString() } });
    // Not told yet: the lead time is still ahead. BOS-3963: until then a routine wake still starts a run.
    expect(c.messages).toHaveLength(0);
    const other = await c.ticket(3);
    await c.scheduler.wake({ agentId: await c.worker("Zed"), reason: "nudge", ticketId: other, note: "routine" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 1 });
    // The screen says Boss Man is doing it, and when it asks agents to finish.
    const m = (await c.maint()) as { kind: string; wrapTie: { by?: string; tellAt?: string; runner?: { stage: string } } };
    expect(m).toMatchObject({ kind: "wrapup", wrapTie: { by: "boss-man", tellAt: h!.auto!.tellAt, runner: { stage: "queued" } } });
    // At the lead time both running agents are told, once each.
    c.advance(4 * MIN);
    await c.maintenance.step();
    expect(c.messages.map((x) => x.text)).toEqual([expect.stringContaining(WRAP_UP_AUTO), expect.stringContaining(WRAP_UP_AUTO)]);
    await c.maintenance.step();
    expect(c.messages).toHaveLength(2);
    // From the lead time new work is held.
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "nudge", note: "routine" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0 });
    expect((await c.db.select().from(wakes).where(eq(wakes.status, "queued"))).map((w) => w.statusReason)).toContain(WRAPUP_HOLD_REASON);
    for (const cmd of c.commands) await c.endRun(cmd.runId);
    // The trial ends; the runner request goes to the host, builds, and the drain takes the wrap-up over and swaps.
    c.advance(11 * MIN);
    await c.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await c.db.delete(settings).where(eq(settings.key, "self_deploy_runner_due"));
    await c.report({ id: "runner-1", target: "runner", result: "running" });
    await c.maintenance.step();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", tie: { runner: { stage: "building" } } });
    await c.drainFile();
    await c.maintenance.step();
    await c.maintenance.step();
    expect(await getHold(c.db)).toBeNull();
    expect(((await c.maint()) as { last?: { body: string } }).last?.body).toContain("The wrap-up Boss Man started");
  });

  it("queued with less than the lead time left: agents are asked at once", async () => {
    const c = (ctx = await setup());
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "woken by owner" });
    await c.scheduler.tick();
    const trialEnd = new Date(c.now().getTime() + 3 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    expect(c.messages.map((x) => x.text)).toEqual([expect.stringContaining(WRAP_UP_AUTO)]);
  });

  it("the trial is switched back: the queued update is cancelled and the wrap-up lifts by itself, and work restarts", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", auto: expect.any(Object) });
    // Past the lead time new work is held.
    c.advance(5 * MIN);
    await c.maintenance.step();
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "nudge", note: "routine" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0 });
    // The host switched the server back in its trial: the deploy wait ends and the queued press is cancelled.
    await c.report({ id: ID, target: "server", result: "rolled_back" });
    await c.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await c.db.delete(settings).where(eq(settings.key, "self_deploy_runner_due"));
    await c.maintenance.step();
    expect(await getHold(c.db)).toBeNull();
    expect((await c.maint()).last).toMatchObject({ title: "Wrap-up lifted: the server update was switched back" });
    await c.scheduler.tick();
    expect(c.commands).toHaveLength(1); // the held wake started
  });

  it("the queued update is cancelled by the owner: lifts after the grace minute", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    await c.db.delete(settings).where(eq(settings.key, "self_deploy_runner_due"));
    await c.maintenance.step();
    c.advance(2 * MIN);
    await c.maintenance.step();
    expect(await getHold(c.db)).toBeNull();
    expect((await c.maint()).last).toMatchObject({ title: "Wrap-up lifted: the runner update was cancelled" });
  });

  // BOS-5101: the update is live on trial, a repeat request is refused as "already handled", and the runner update is
  // queued behind the trial. That replay refusal says nothing about the update: one wrap-up, no "update failed", and
  // the runner update goes to the host once the trial ends.
  it("a repeat request refused as already handled is not a failed update: one wrap-up, no false failure, no false unchanged wake, and the runner update starts after the trial", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    const avail = { checkedAt: c.now().toISOString(), deployed: "b".repeat(40), tip: "b".repeat(40), commits: [], paths: [], infraPaths: [], runnerChanged: false, changedServices: [], pendingServices: [] };
    await writeFile(path.join(c.dir, "outbox", "available.json"), JSON.stringify(avail));
    // The owner's approved update card, for the commit the live server already runs.
    await c.db.insert(decisions).values({ id: ID, companyId: c.co.id, kind: "approval", question: "Deploy Boss Man?", options: ["Deploy"], recommendedOption: "Deploy", status: "answered", answer: "Deploy", answeredAt: c.now(), context: { type: "self_deploy", target: "server", commit: "b".repeat(40), fromCommit: "a".repeat(40) } } as never);
    await c.report({ id: ID, target: "server", result: "rejected", message: "Rejected: this request was already handled." });
    await c.pass();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", auto: expect.any(Object), forUpdate: "runner" });
    // The sync pass sees the live server already on the approved commit and the replay refusal: no "did not change" wake.
    await c.selfDeploy.sync();
    const wakesNow = await c.db.select().from(wakes);
    expect(wakesNow.filter((w) => /did not change/.test(w.note ?? ""))).toHaveLength(0);
    // More passes keep the same one wrap-up: no lift, no second record, and no failed-update notice.
    await c.pass();
    await c.pass();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup" });
    expect(await updateHoldHistory(c.db, c.now).list(10)).toHaveLength(1);
    const notices = await c.db.select().from(notifications);
    expect(notices.filter((n) => /update failed/i.test(n.title ?? "") || /still on the earlier version/i.test(n.body ?? "") || /update refused/i.test(n.title ?? ""))).toHaveLength(0);
    expect((await c.maint()).last?.title ?? "").not.toMatch(/update failed/i);
    // The trial ends; the queued runner update goes to the host and the wrap-up stays one record until its drain.
    c.advance(14 * MIN);
    await c.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await c.put("self_deploy_runner_due", { commit: "b".repeat(40), fromCommit: "a".repeat(40), after: new Date(Date.now() - 1000).toISOString(), offer: true, pressed: c.now().toISOString() });
    await c.selfDeploy.syncPass(null, avail);
    const req = JSON.parse(await readFile(path.join(c.dir, "inbox", "request.json"), "utf8")) as { target: string; commit: string };
    expect(req).toMatchObject({ target: "runner", commit: "b".repeat(40) });
    await c.maintenance.step();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", tie: { runner: { stage: "building" } } });
    expect(await updateHoldHistory(c.db, c.now).list(10)).toHaveLength(1);
  });

  it("new host shape: status.json keeps the real deployed result and replayed.json holds the replay refusal: one wrap-up and no false failure", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    const avail = { checkedAt: c.now().toISOString(), deployed: "b".repeat(40), tip: "b".repeat(40), commits: [], paths: [], infraPaths: [], runnerChanged: false, changedServices: [], pendingServices: [] };
    await writeFile(path.join(c.dir, "outbox", "available.json"), JSON.stringify(avail));
    await c.db.insert(decisions).values({ id: ID, companyId: c.co.id, kind: "approval", question: "Deploy Boss Man?", options: ["Deploy"], recommendedOption: "Deploy", status: "answered", answer: "Deploy", answeredAt: c.now(), context: { type: "self_deploy", target: "server", commit: "b".repeat(40), fromCommit: "a".repeat(40) } } as never);
    // The real result is the deployed update; the later re-send was refused into its own replayed.json.
    await c.report({ id: ID, target: "server", result: "deployed", message: "Deployed aaaaaaaa to bbbbbbbb." });
    await c.replayedFile({ id: ID, target: "server", result: "rejected", message: "Rejected: this request was already handled.", replayed: "true" });
    await c.pass();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", auto: expect.any(Object), forUpdate: "runner" });
    await c.selfDeploy.sync();
    const wakesNow = await c.db.select().from(wakes);
    expect(wakesNow.filter((w) => /did not change/.test(w.note ?? ""))).toHaveLength(0);
    await c.pass();
    await c.pass();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup" });
    expect(await updateHoldHistory(c.db, c.now).list(10)).toHaveLength(1);
    const notices = await c.db.select().from(notifications);
    expect(notices.filter((n) => /update failed/i.test(n.title ?? "") || /still on the earlier version/i.test(n.body ?? "") || /update refused/i.test(n.title ?? ""))).toHaveLength(0);
  });

  it("drain cap: the runner update is still only queued well after the trial's end, so the wrap-up gives up and work restarts", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 5 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    expect(await getHold(c.db)).not.toBeNull();
    // The trial ends but something else holds the press back: it stays queued.
    // (pass() already moved the clock 30 s; this lands about a minute short of the grace's end.)
    c.advance(5 * MIN + AUTO_WRAPUP_QUEUED_GRACE_MIN * MIN - 90_000);
    await c.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await c.maintenance.step();
    expect(await getHold(c.db)).not.toBeNull();
    c.advance(2 * MIN);
    await c.maintenance.step();
    expect(await getHold(c.db)).toBeNull();
    expect((await c.maint()).last).toMatchObject({ title: expect.stringContaining(`within ${AUTO_WRAPUP_QUEUED_GRACE_MIN} minutes of the trial's end`) });
  });

  it("an urgent and a fixes-live wake still start during it; a routine one is held once agents are asked to finish", async () => {
    const c = (ctx = await setup());
    const urgent = await c.ticket(1, { urgent: true });
    const plain = await c.ticket(2);
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    c.advance(5 * MIN);
    await c.maintenance.step();
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "assigned", ticketId: urgent });
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "nudge", ticketId: plain, note: "routine" });
    await c.scheduler.tick();
    expect((await c.db.select().from(runs)).map((r) => [r.ticketId, r.passedUpdateHold])).toEqual([[urgent, true]]);
    // The urgent run is never told to wrap up.
    c.advance(MIN);
    await c.maintenance.step();
    expect(c.messages).toHaveLength(0);
  });

  it("the owner presses Ask agents to wrap up too: same hold, agents told now with the owner's words, and Boss Man does not tell them again", async () => {
    const c = (ctx = await setup());
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "woken by owner" });
    await c.scheduler.tick();
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    const before = await getHold(c.db);
    expect((await c.req("POST", "/api/maintenance/wrapup", {})).statusCode).toBeLessThan(300);
    const after = await getHold(c.db);
    expect(after).toMatchObject({ kind: "wrapup", since: before!.since, ownerPressedAt: expect.any(String), auto: { startsAt: trialEnd.toISOString() } });
    expect(c.messages.map((x) => x.text)).toEqual([expect.stringContaining(WRAP_UP_ASKED)]);
    c.advance(10 * MIN);
    await c.maintenance.step();
    expect(c.messages).toHaveLength(1);
    // The screen now words it as the owner's ask.
    expect(((await c.maint()) as { wrapTie: { by?: string } }).wrapTie.by).toBeUndefined();
  });

  it("the owner cancels it: work restarts and Boss Man does not start it again for the same press", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    expect((await c.req("POST", "/api/maintenance/cancel", {})).statusCode).toBeLessThan(300);
    expect(await getHold(c.db)).toBeNull();
    await c.pass();
    await c.pass();
    expect(await getHold(c.db)).toBeNull();
  });

  // BOS-2808: before, only a hold Boss Man started recorded the "don't start again" marker, so cancelling the owner's own
  // wrap-up was undone by Boss Man's wrap-up on the next read of the chain (about 30 s later).
  it("the owner cancels their own wrap-up while a runner update is queued behind the trial: Boss Man does not start one", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.req("POST", "/api/maintenance/wrapup", {});
    await c.queueRunner(trialEnd);
    await c.pass();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", forUpdate: "runner" });
    expect((await getHold(c.db))!.auto).toBeUndefined();
    expect((await c.req("POST", "/api/maintenance/cancel", {})).statusCode).toBeLessThan(300);
    expect(await getHold(c.db)).toBeNull();
    await c.pass();
    await c.pass();
    c.advance(5 * MIN);
    await c.pass();
    expect(await getHold(c.db)).toBeNull();
    // The cancel note says so, as for Boss Man's own wrap-up.
    expect((await c.maint()).last.body).toContain("Boss Man won't wrap up again for this runner update");
  });

  it("after the owner cancels their own wrap-up for one runner press, a later, different press still gets Boss Man's wrap-up", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.req("POST", "/api/maintenance/wrapup", {});
    await c.queueRunner(trialEnd);
    await c.pass();
    await c.req("POST", "/api/maintenance/cancel", {});
    await c.pass();
    expect(await getHold(c.db)).toBeNull();
    // The owner cancels that press and presses Build and update runners again: a new press, with its own time.
    await c.db.delete(settings).where(eq(settings.key, "self_deploy_runner_due"));
    c.advance(MIN);
    await c.queueRunner(trialEnd);
    await c.pass();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", auto: expect.any(Object) });
  });

  it("the owner cancels their own wrap-up with nothing queued: a runner update queued later still gets Boss Man's wrap-up", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.req("POST", "/api/maintenance/wrapup", {});
    await c.req("POST", "/api/maintenance/cancel", {});
    expect((await c.maint()).last.body).not.toContain("Boss Man won't wrap up again");
    await c.queueRunner(trialEnd);
    await c.pass();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", auto: expect.any(Object) });
  });

  it("the owner pressed first: Boss Man adds no second hold and keeps the owner's words", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.req("POST", "/api/maintenance/wrapup", {});
    const first = await getHold(c.db);
    await c.queueRunner(trialEnd);
    await c.pass();
    const h = await getHold(c.db);
    expect(h).toMatchObject({ kind: "wrapup", since: first!.since, forUpdate: "runner" });
    expect(h!.auto).toBeUndefined();
  });

  // Before BOS-2786 the dispatcher read the hold through runnerCardHold, which leaves a wrap-up out: the owner's "no new
  // checks either" was never enforced, and merge checks kept starting during a wrap-up.
  it("a wrap-up (the owner's or Boss Man's) hands no new check to the runner; it starts once the wrap-up ends", async () => {
    const c = (ctx = await setup());
    await c.put("check_queue_mode", "server");
    const t = await c.ticket(7);
    const [p] = await c.db.select({ id: tickets.projectId }).from(tickets).where(eq(tickets.id, t));
    await c.req("POST", "/api/maintenance/wrapup", {});
    await c.db.insert(checkJobs).values({ companyId: c.co.id, projectId: p!.id, ticketId: t, kind: "merge", scope: "full", commit: "c1", tree: "t1", state: "queued" });
    await c.checks.pump();
    expect((await c.db.select().from(checkJobs)).map((j) => j.state)).toEqual(["queued"]);
    // The same queue with no wrap-up: the runner takes it (so the hold, not the setup, kept it back above).
    await c.req("POST", "/api/maintenance/cancel", {});
    await c.checks.pump();
    expect((await c.db.select().from(checkJobs)).map((j) => j.state)).toEqual(["running"]);
  });

  // BOS-3963: before this, the owner's wrap-up stayed on through the whole trial for the queued runner update (stepTie keeps
  // it for the runner step), so agents sat idle 15 to 19 minutes after go-live in 21 of 32 updates, 30 Nov to 7 Dec.
  it("the owner's wrap-up for a server update with runners queued after it: agent runs start again at go-live, checks stay held, and the drain starts only at the lead time", async () => {
    const c = (ctx = await setup());
    await c.put("check_queue_mode", "server");
    // "Deploy, then update runners after the trial": the server update waits for a quiet machine; the owner presses wrap-up.
    const approvedAt = c.now().toISOString();
    await c.put("deploy_wait", { decisionId: ID, commit: "b".repeat(40), fromCommit: "a".repeat(40), approvedAt, phase: "waiting", deadline: new Date(c.now().getTime() + 30 * MIN).toISOString(), minutes: 30, origin: "approve", thenRunners: true });
    expect((await c.req("POST", "/api/maintenance/wrapup", {})).statusCode).toBeLessThan(300);
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", tie: { server: { stage: "approved", joinedLive: false }, runner: { stage: "queued" } } });
    const zed = await c.worker("Zed");
    const t1 = await c.ticket(1, { assigneeAgentId: zed });
    await c.scheduler.wake({ agentId: zed, reason: "assigned", ticketId: t1 });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0 });
    // The update goes in: live now, on its 15-minute trial.
    c.advance(5 * MIN);
    const live = c.now();
    const trialEnd = new Date(live.getTime() + 15 * MIN);
    await c.put("deploy_wait", { decisionId: ID, commit: "b".repeat(40), fromCommit: "a".repeat(40), approvedAt, phase: "window", windowUntil: trialEnd.toISOString(), deadline: trialEnd.toISOString(), minutes: 30, origin: "approve", thenRunners: true });
    await c.maintenance.step();
    const h = await getHold(c.db);
    expect(h).toMatchObject({ kind: "wrapup", forUpdate: "runner", auto: { startsAt: trialEnd.toISOString(), tellAt: new Date(trialEnd.getTime() - AUTO_WRAPUP_TELL_LEAD_MIN * MIN).toISOString() } });
    expect(h!.ownerPressedAt).toBeUndefined();
    // BOS-4476: after the hand-over the wait is for the runner update and ends from the update chain (trial end plus the
    // queued grace), not 60 minutes after the owner's press.
    const wrap = (await activeWaits(c.db)).find((w) => w.kind === "wrapup")!;
    expect(wrap).toMatchObject({ forUpdate: "runner", endsAt: new Date(trialEnd.getTime() + AUTO_WRAPUP_QUEUED_GRACE_MIN * MIN).toISOString() });
    expect(wrap.waitingOn).toContain("for the runner update");
    // Within a minute of go-live the assignment held before go-live starts, and so does a nudge.
    c.advance(30_000);
    expect(await c.scheduler.tick()).toMatchObject({ launched: 1 });
    const t2 = await c.ticket(2);
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "nudge", ticketId: t2, note: "routine" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 1 });
    expect((await c.db.select().from(runs)).map((r) => [r.ticketId, r.passedUpdateHold])).toEqual(expect.arrayContaining([[t1, false], [t2, false]]));
    // A check is still not handed to the runner: checks stay held under the wrap-up.
    const [p] = await c.db.select({ id: tickets.projectId }).from(tickets).where(eq(tickets.id, t1));
    await c.db.insert(checkJobs).values({ companyId: c.co.id, projectId: p!.id, ticketId: t1, kind: "merge", scope: "full", commit: "c1", tree: "t1", state: "queued" });
    await c.checks.pump();
    expect((await c.db.select().from(checkJobs)).map((j) => j.state)).toEqual(["queued"]);
    // Nobody is asked to finish before the lead time.
    await c.maintenance.step();
    expect(c.messages.filter((m) => m.text.includes(WRAP_UP_AUTO))).toHaveLength(0);
    // At the lead time (no earlier than AUTO_WRAPUP_TELL_LEAD_MIN before the trial's end) both runs are asked, and new work is held.
    c.advance(Date.parse(h!.auto!.tellAt) - c.now().getTime());
    await c.maintenance.step();
    expect(c.messages.filter((m) => m.text.includes(WRAP_UP_AUTO))).toHaveLength(2);
    const t3 = await c.ticket(3);
    await c.scheduler.wake({ agentId: await c.worker("Amy"), reason: "assigned", ticketId: t3 });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0 });
    expect((await c.db.select().from(wakes).where(eq(wakes.ticketId, t3)))[0]?.statusReason).toBe(WRAPUP_HOLD_REASON);
  });

  // (Pressed once the server is already live, it stays theirs too: "the owner pressed first" above.)
  it("the owner's wrap-up stays theirs when the trial ended before the next pass", async () => {
    const c = (ctx = await setup());
    const approvedAt = c.now().toISOString();
    await c.put("deploy_wait", { decisionId: ID, commit: "b".repeat(40), fromCommit: "a".repeat(40), approvedAt, phase: "waiting", deadline: new Date(c.now().getTime() + 30 * MIN).toISOString(), minutes: 30, origin: "approve", thenRunners: true });
    await c.req("POST", "/api/maintenance/wrapup", {});
    // The next pass only comes after the trial window it reports has already closed: nothing to hand over to.
    const trialEnd = new Date(c.now().getTime() - MIN);
    await c.put("deploy_wait", { decisionId: ID, commit: "b".repeat(40), fromCommit: "a".repeat(40), approvedAt, phase: "window", windowUntil: trialEnd.toISOString(), deadline: trialEnd.toISOString(), minutes: 30, origin: "approve", thenRunners: true });
    await c.maintenance.step();
    expect((await getHold(c.db))!.auto).toBeUndefined();
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "nudge", note: "routine" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0 });
  });

  // BOS-3955: a restart partway through the wait. The hand-over lives only in the saved hold row (auto, handedOverAt), so a
  // server that restarts after it, before the lead time, must still let agent runs start and keep checks held; one that
  // restarts after the lead time must hold runs and still ask the running agents once, not again.
  it("a server restart after the hand-over and again after the lead time: runs start, then are held; checks stay held throughout", async () => {
    const c = (ctx = await setup());
    await c.put("check_queue_mode", "server");
    const approvedAt = c.now().toISOString();
    await c.put("deploy_wait", { decisionId: ID, commit: "b".repeat(40), fromCommit: "a".repeat(40), approvedAt, phase: "waiting", deadline: new Date(c.now().getTime() + 30 * MIN).toISOString(), minutes: 30, origin: "approve", thenRunners: true });
    expect((await c.req("POST", "/api/maintenance/wrapup", {})).statusCode).toBeLessThan(300);
    c.advance(5 * MIN);
    const trialEnd = new Date(c.now().getTime() + 15 * MIN);
    await c.put("deploy_wait", { decisionId: ID, commit: "b".repeat(40), fromCommit: "a".repeat(40), approvedAt, phase: "window", windowUntil: trialEnd.toISOString(), deadline: trialEnd.toISOString(), minutes: 30, origin: "approve", thenRunners: true });
    await c.maintenance.step();
    const handed = await getHold(c.db);
    expect(handed).toMatchObject({ kind: "wrapup", auto: expect.any(Object), handedOverAt: expect.any(String) });
    // Restart 1: after the hand-over, before the lead time.
    c.advance(MIN);
    const s1 = await c.restart();
    ctx = { ...c, ...s1 };
    await s1.maintenance.step();
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", auto: handed!.auto, handedOverAt: handed!.handedOverAt });
    const zed = await c.worker("Zed");
    const t1 = await c.ticket(1, { assigneeAgentId: zed });
    await s1.scheduler.wake({ agentId: zed, reason: "assigned", ticketId: t1 });
    expect(await s1.scheduler.tick()).toMatchObject({ launched: 1 });
    const [p] = await c.db.select({ id: tickets.projectId }).from(tickets).where(eq(tickets.id, t1));
    await c.db.insert(checkJobs).values({ companyId: c.co.id, projectId: p!.id, ticketId: t1, kind: "merge", scope: "full", commit: "c1", tree: "t1", state: "queued" });
    await s1.checks.pump();
    expect((await c.db.select().from(checkJobs)).map((j) => j.state)).toEqual(["queued"]);
    // Restart 2: after the lead time. The running agent is asked once, new runs are held, the check still waits.
    c.advance(Date.parse(handed!.auto!.tellAt) - c.now().getTime() + MIN);
    const s2 = await c.restart();
    ctx = { ...c, ...s2 };
    await s2.maintenance.step();
    await s2.maintenance.step();
    expect(c.messages.filter((m) => m.text.includes(WRAP_UP_AUTO))).toHaveLength(1);
    const t2 = await c.ticket(2);
    await s2.scheduler.wake({ agentId: await c.worker("Amy"), reason: "assigned", ticketId: t2 });
    expect(await s2.scheduler.tick()).toMatchObject({ launched: 0 });
    expect((await c.db.select().from(wakes).where(eq(wakes.ticketId, t2)))[0]?.statusReason).toBe(WRAPUP_HOLD_REASON);
    await s2.checks.pump();
    expect((await c.db.select().from(checkJobs)).map((j) => j.state)).toEqual(["queued"]);
  });

  it("nothing queued, or a queue with no trial in front: Boss Man starts nothing", async () => {
    const c = (ctx = await setup());
    await c.onTrial(new Date(c.now().getTime() + 14 * MIN));
    await c.pass();
    expect(await getHold(c.db)).toBeNull();
    await c.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await c.queueRunner(new Date(c.now().getTime() - MIN));
    await c.pass();
    expect(await getHold(c.db)).toBeNull();
  });

  // BOS-4751: 24 Dec. The runner update was queued behind the server update's trial, but a merged change to
  // scripts/update-runner.sh was newer than the live server commit, so the runner update could not start at all.
  // Boss Man wrapped up, held checks and asked agents to finish for an update that could never run, then gave up silently.
  it("a merged update-runner.sh change that is not live: no wrap-up hold or ask, and the owner is told once with the ticket its Updates panel shows (BOS-4751)", async () => {
    const c = (ctx = await setup());
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "woken by owner" });
    await c.scheduler.tick();
    const trialEnd = new Date(c.now().getTime() + 14 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.runnerFixMerged(1717, "b".repeat(40), "c".repeat(40));
    await c.pass();
    expect(await getHold(c.db)).toBeNull();
    c.advance(5 * MIN);
    await c.maintenance.step();
    expect(c.messages).toHaveLength(0);
    // The sync pass tells the owner once, in plain words, naming the ticket that must go live and that nothing is needed.
    await c.selfDeploy.sync();
    const notices = async () => (await c.db.select().from(notifications)).filter((n) => n.title === "Runner update is waiting");
    expect(await notices()).toHaveLength(1);
    const body = (await notices())[0]!.body;
    expect(body).toContain("BOS-1717 to go live");
    expect(body).toContain("You don't need to do anything for the runner update");
    // The Updates panel carries the same reason (the web renders `blocked` in the same sentence).
    const queue = (await c.selfDeploy.overview()).runnerQueue!;
    expect(queue.blocked).toContain("BOS-1717 to go live");
    expect(queue.why).toBe(queue.blocked);
    await c.selfDeploy.syncPass(null, null);
    expect(await notices()).toHaveLength(1);
  });

  it("when Boss Man's wrap-up gives up, the lifted notice and hold record name the update-script blocker (BOS-4751)", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 5 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    expect(await getHold(c.db)).not.toBeNull();
    // The runner-update fix lands during the trial, after Boss Man's wrap-up already started.
    await c.runnerFixMerged(1717, "b".repeat(40), "c".repeat(40));
    c.advance(5 * MIN + AUTO_WRAPUP_QUEUED_GRACE_MIN * MIN + 2 * MIN);
    await c.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await c.maintenance.step();
    expect(await getHold(c.db)).toBeNull();
    expect((await c.maint()).last?.body).toContain("BOS-1717 to go live");
    const rec = (await updateHoldHistory(c.db, c.now).list(5))[0]!;
    expect(rec.endBody).toContain("BOS-1717 to go live");
    expect(rec.events.map((e) => e.text).join(" ")).toContain("BOS-1717 to go live");
  });

  it("the owner's wrap-up pressed before go-live, with the queued runner update blocked by an unlive update-script change: lifts at go-live and names the blocker, so work restarts (BOS-4751)", async () => {
    const c = (ctx = await setup());
    const approvedAt = c.now().toISOString();
    await c.put("deploy_wait", { decisionId: ID, commit: "b".repeat(40), fromCommit: "a".repeat(40), approvedAt, phase: "waiting", deadline: new Date(c.now().getTime() + 30 * MIN).toISOString(), minutes: 30, origin: "approve", thenRunners: true });
    expect((await c.req("POST", "/api/maintenance/wrapup", {})).statusCode).toBeLessThan(300);
    expect(await getHold(c.db)).toMatchObject({ kind: "wrapup", tie: { server: { stage: "approved", joinedLive: false }, runner: { stage: "queued" } } });
    // The server update goes live on its trial; the runner update queued behind it is blocked because a merged fix to
    // scripts/update-runner.sh is newer than what now runs, so it cannot start at the trial's end.
    c.advance(5 * MIN);
    const trialEnd = new Date(c.now().getTime() + 15 * MIN);
    await c.runnerFixMerged(1717, "b".repeat(40), "c".repeat(40));
    await c.put("deploy_wait", { decisionId: ID, commit: "b".repeat(40), fromCommit: "a".repeat(40), approvedAt, phase: "window", windowUntil: trialEnd.toISOString(), deadline: trialEnd.toISOString(), minutes: 30, origin: "approve", thenRunners: true });
    await c.queueRunner(trialEnd);
    await c.maintenance.step();
    expect(await getHold(c.db)).toBeNull();
    expect((await c.maint()).last).toMatchObject({ title: "Wrap-up lifted: the runner update did not start", body: expect.stringContaining("BOS-1717 to go live") });
    expect((await c.maint()).last.body).toContain("Work has restarted.");
    // Work starts again at once instead of waiting out the trial or the queued grace.
    const zed = await c.worker("Zed");
    const t1 = await c.ticket(1, { assigneeAgentId: zed });
    await c.scheduler.wake({ agentId: zed, reason: "assigned", ticketId: t1 });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 1 });
  });

  it("when Boss Man's wrap-up gives up, another blocker (a server update waiting for the host) is named too (BOS-4751)", async () => {
    const c = (ctx = await setup());
    const trialEnd = new Date(c.now().getTime() + 5 * MIN);
    await c.onTrial(trialEnd);
    await c.queueRunner(trialEnd);
    await c.pass();
    expect(await getHold(c.db)).not.toBeNull();
    // Another lasting blocker: a server update already waiting for the host.
    await writeFile(path.join(c.dir, "inbox", "request.json"), JSON.stringify({ id: "11111111-2222-4333-8444-555555555555", target: "server", commit: "d".repeat(40) }));
    c.advance(5 * MIN + AUTO_WRAPUP_QUEUED_GRACE_MIN * MIN + 2 * MIN);
    await c.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await c.maintenance.step();
    expect(await getHold(c.db)).toBeNull();
    expect((await c.maint()).last?.body).toContain("already waiting for the host");
    const rec = (await updateHoldHistory(c.db, c.now).list(5))[0]!;
    expect(rec.endBody).toContain("already waiting for the host");
    expect(rec.events.map((e) => e.text).join(" ")).toContain("already waiting for the host");
  });
});
