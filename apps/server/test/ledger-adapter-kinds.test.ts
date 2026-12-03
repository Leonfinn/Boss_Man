// DR-085 (BOS-3246): the adapter kinds and the update faults of the stuck-work ledger: schedule-missed (D3), skipped-streak (D4),
// push-loopback (D5), worker-not-connected (D6), update-cancelled-unattended (C1) and card-closed-not-live (C2). Each detector is
// built over a fake git host, a local HTTP server standing in for ntfy, or rows in the database; the clock is injected. No sleeps.
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, checkWorkers, decisions, deployTargets, deploys, projects, settings, wakes } from "../src/db/schema.js";
import { stuckLedger } from "../src/services/stuck-ledger.js";
import type { AdapterDetector, AdapterKind } from "../src/services/ledger-types.js";
import type { gitHostService } from "../src/services/git-hosts.js";
import { scheduleMissedService } from "../src/services/schedule-missed.js";
import { parseSmokeOutcome, skippedStreakService } from "../src/services/skipped-streak.js";
import { pushLoopbackService, PUSH_LOOPBACK_KEY } from "../src/services/push-loopback.js";
import { workerWatchService } from "../src/services/worker-watch.js";
import { notificationsService } from "../src/services/notifications.js";

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
const MIN = 60_000;
let clock: Date;
let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  clock = new Date("2026-12-01T10:00:00Z"); // a Tuesday
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const companyId = ((await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "App Co" } })).json() as { company: { id: string } }).company.id;
  const [infra] = await db.insert(agents).values({ companyId, name: "Dougal", role: "worker", agentKind: "claude", template: "senior-infra" }).returning();
  const [rm] = await db.insert(agents).values({ companyId, name: "Holly", role: "worker", agentKind: "claude", template: "release-manager", title: "Release Manager" }).returning();
  await db.delete(wakes);
  let live: string | null = "0000000000000000";
  const ledgerOf = (adapters: Partial<Record<AdapterKind, AdapterDetector>> = {}) =>
    stuckLedger(db, { alerts: built.alerts, homeCompany: async () => companyId, now: () => clock, adapters, jobs: built.jobBeats, liveCommit: () => live });
  // The fixture's lone builder (Dougal) has nothing to start, so after 10 minutes BOS-3430's "Ready is running low" fault also
  // appears; this file is about the adapter kinds, so that card is left out of the count.
  const faultCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`, sql`${decisions.question} not like '%Ready is running low%'`));
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * MIN));
  return { db, close, built, companyId, infra: infra!, rm: rm!, ledgerOf, faultCards, advance, setLive: (c: string | null) => (live = c) };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

type FakeRun = { id: number; event: string; status: string; createdAt: string };
function fakeGit(o: { files?: Record<string, string>; runs?: Record<string, FakeRun[]>; jobs?: Record<number, Array<{ name: string; conclusion: string | null }>> }) {
  return {
    treePaths: async () => [...Object.keys(o.files ?? {}).map((f) => `.github/workflows/${f}`), "README.md"],
    fileText: async (_c: unknown, _t: unknown, path: string) => (o.files ?? {})[path.split("/").pop()!] ?? null,
    runsOfWorkflow: async (_c: unknown, _t: unknown, file: string) => (o.runs ?? {})[file] ?? [],
    runJobs: async (_c: unknown, _t: unknown, id: number) => (o.jobs ?? {})[id] ?? [],
  } as unknown as ReturnType<typeof gitHostService>;
}
async function addProject(db: Db, companyId: string) {
  const [p] = await db.insert(projects).values({ companyId, name: "Boss Man", repoUrl: "https://github.com/example/boss-man", gitHost: "github", gitApiBase: "https://api.github.com" }).returning();
  return p!;
}

describe("schedule-missed (D3)", () => {
  const RELEASE = "name: Release\non:\n  schedule:\n    - cron: \"23 10 * * 2\"\n  workflow_dispatch:\njobs: {}\n";
  const CI = "name: CI\non:\n  schedule:\n    - cron: \"17 3 * * *\"\n";

  it("raises once, to the release manager, when the Release cron time passed 30 minutes ago with no scheduled run; a manual run does not count", async () => {
    await addProject(ctx.db, ctx.companyId);
    const runs: Record<string, FakeRun[]> = { "ci.yml": [{ id: 5, event: "schedule", status: "completed", createdAt: "2026-12-01T03:20:00Z" }], "release.yml": [{ id: 4, event: "workflow_dispatch", status: "completed", createdAt: "2026-12-01T10:30:00Z" }] };
    const det = scheduleMissedService(ctx.db, { gitHosts: fakeGit({ files: { "release.yml": RELEASE, "ci.yml": CI }, runs }), gitToken: async () => "tok" });
    const ledger = ctx.ledgerOf({ "schedule-missed": det });
    expect(await det.find(clock, ctx.companyId)).toEqual([]); // 10:00: the detector has seen both files before the Release time
    ctx.advance(50); // 10:50, 27 minutes after the cron time
    expect(await det.find(clock, ctx.companyId)).toEqual([]);
    ctx.advance(4); // 10:54
    await ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.forAgentId).toBe(ctx.rm.id);
    expect(cards[0]!.question).toContain("release.yml");
    expect(cards[0]!.question).toContain("10:23 UTC");
    // Later passes (past the detector's own spacing) add nothing while the card is open.
    ctx.advance(11);
    await ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    // A scheduled run appears: the card's closer says it is over.
    runs["release.yml"] = [{ id: 6, event: "schedule", status: "queued", createdAt: "2026-12-01T11:02:00Z" }];
    const ref = JSON.parse(JSON.stringify((cards[0]!.context as { clearWhen: Array<{ ref: unknown }> }).clearWhen[0]!.ref)) as Record<string, unknown>;
    expect(await ledger.metReason("schedule-missed", `${ref.projectId}:release.yml`, ref, ctx.companyId)).toBe("a scheduled run has started");
  });

  it("raises nothing when every scheduled workflow ran on time, and for a project that is not on GitHub", async () => {
    const p = await addProject(ctx.db, ctx.companyId);
    const runs: Record<string, FakeRun[]> = { "ci.yml": [{ id: 5, event: "schedule", status: "completed", createdAt: "2026-12-01T03:20:00Z" }], "release.yml": [{ id: 7, event: "schedule", status: "completed", createdAt: "2026-12-01T10:31:00Z" }] };
    const det = scheduleMissedService(ctx.db, { gitHosts: fakeGit({ files: { "release.yml": RELEASE, "ci.yml": CI }, runs }), gitToken: async () => "tok" });
    expect(await det.find(clock, ctx.companyId)).toEqual([]); // seen at 10:00
    ctx.advance(120);
    expect(await det.find(clock, ctx.companyId)).toEqual([]);
    await ctx.db.update(projects).set({ gitHost: null }).where(eq(projects.id, p.id));
    runs["release.yml"] = [];
    const det2 = scheduleMissedService(ctx.db, { gitHosts: fakeGit({ files: { "release.yml": RELEASE }, runs }), gitToken: async () => "tok" });
    expect(await det2.find(clock, ctx.companyId)).toEqual([]);
  });

  it("a schedule added or changed after its time today raises nothing for that time (BOS-3246 review); one that was there and missed still does, also after a restart", async () => {
    await addProject(ctx.db, ctx.companyId);
    const files: Record<string, string> = { "release.yml": RELEASE };
    const runs: Record<string, FakeRun[]> = { "release.yml": [{ id: 4, event: "schedule", status: "completed", createdAt: "2026-12-01T10:24:00Z" }] };
    const gitHosts = fakeGit({ files, runs });
    const det = scheduleMissedService(ctx.db, { gitHosts, gitToken: async () => "tok" });
    expect(await det.find(clock, ctx.companyId)).toEqual([]); // 10:00, release.yml seen
    // 15:00: a nightly workflow (03:17 every day) is merged. Its time today is past, there is no run, and none was owed.
    ctx.advance(5 * 60);
    files["ci.yml"] = CI;
    expect(await det.find(clock, ctx.companyId)).toEqual([]);
    // The Release run of 10:24 is gone from the list: that one was owed (the line was there) and is reported, only that one.
    runs["release.yml"] = [];
    ctx.advance(30);
    const restarted = scheduleMissedService(ctx.db, { gitHosts, gitToken: async () => "tok" }); // a restart keeps what was first seen
    const found = await restarted.find(clock, ctx.companyId);
    expect(found.map((c) => c.ref.file)).toEqual(["release.yml"]);
    // The next morning the nightly run is owed and does not come: now it raises.
    runs["release.yml"] = [{ id: 4, event: "schedule", status: "completed", createdAt: "2026-12-01T10:24:00Z" }]; // the Release run turned up after all
    ctx.advance(13 * 60);
    const next = await restarted.find(clock, ctx.companyId); // 04:30 Wednesday, 73 minutes after the 03:17 time
    expect(next.map((c) => c.ref.file)).toEqual(["ci.yml"]);
  });
});

describe("skipped-streak (D4)", () => {
  const skippedSmoke = "Deployed. Smoke checks: skipped (address pass; signin skipped (not set up: no smoke account file); ticket skipped (not signed in); runner pass; agent_run skipped (not scripted: it costs model tokens)).";
  const passedSmoke = "Deployed. Smoke checks: passed (address pass; signin pass; ticket pass; runner pass; agent_run skipped (not scripted: it costs model tokens)).";

  it("reads the smoke part of a staging outcome the way deploys.ts writes it", () => {
    expect(parseSmokeOutcome(skippedSmoke)).toEqual({ run: "skipped", checks: { address: "pass", signin: "skipped", ticket: "skipped", runner: "pass", agent_run: "skipped" } });
    expect(parseSmokeOutcome("Smoke checks: not run.")).toEqual({ run: "not run", checks: {} });
    expect(parseSmokeOutcome("The host never answered this staging request.")).toBeNull();
    expect(parseSmokeOutcome(null)).toBeNull();
  });

  async function stagingDeploys(outcomes: string[]) {
    const [t] = await ctx.db.insert(deployTargets).values({ companyId: ctx.companyId, name: "staging", kind: "ssh", endpoint: "deploy@staging", rules: { hostStaging: true } }).returning();
    for (const [i, outcome] of outcomes.entries()) {
      const at = new Date(clock.getTime() - (outcomes.length - i) * 3_600_000);
      await ctx.db.insert(deploys).values({ companyId: ctx.companyId, targetId: t!.id, ref: `v${i}`, status: "succeeded", outcome, createdAt: at, finishedAt: at });
    }
  }
  const det = () => skippedStreakService(ctx.db, { gitHosts: fakeGit({}), gitToken: async () => undefined });

  it("three staging smokes in a row that skipped the run and the account checks raise one fault each, to the infra engineer; agent_run and a check that passed do not", async () => {
    await stagingDeploys([skippedSmoke, skippedSmoke, skippedSmoke]);
    const found = await det().find(clock, ctx.companyId);
    expect(found.map((c) => c.subject).sort()).toEqual(["staging smoke", "staging smoke: signin", "staging smoke: ticket"]);
    const ledger = ctx.ledgerOf({ "skipped-streak": det() });
    await ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(3);
    expect(new Set(cards.map((c) => c.forAgentId))).toEqual(new Set([ctx.infra.id]));
    expect(cards.map((c) => c.question).join("\n")).toContain('"staging smoke: signin" has said "skipped" on its last 3 runs');
  });

  it("a skip between passes, or fewer than three results, raises nothing; a later pass closes the fault", async () => {
    await stagingDeploys([skippedSmoke, passedSmoke, skippedSmoke]);
    expect(await det().find(clock, ctx.companyId)).toEqual([]);
    const [t] = await ctx.db.select().from(deployTargets);
    await ctx.db.insert(deploys).values({ companyId: ctx.companyId, targetId: t!.id, ref: "v9", status: "succeeded", outcome: skippedSmoke, createdAt: clock, finishedAt: clock });
    await ctx.db.insert(deploys).values({ companyId: ctx.companyId, targetId: t!.id, ref: "v10", status: "succeeded", outcome: skippedSmoke, createdAt: new Date(clock.getTime() + 1), finishedAt: new Date(clock.getTime() + 1) });
    const found = await det().find(clock, ctx.companyId);
    expect(found.map((c) => c.subject)).toContain("staging smoke");
    // A newer pass closes it.
    await ctx.db.insert(deploys).values({ companyId: ctx.companyId, targetId: t!.id, ref: "v11", status: "succeeded", outcome: passedSmoke, createdAt: new Date(clock.getTime() + 2), finishedAt: new Date(clock.getTime() + 2) });
    expect(await det().met("staging smoke", { step: "staging smoke" }, ctx.companyId, clock)).toContain("without skipping");
  });

  it("the weekly Release job skipped on its last three scheduled runs goes to the release manager", async () => {
    await addProject(ctx.db, ctx.companyId);
    const run = (id: number, createdAt: string): FakeRun => ({ id, event: "schedule", status: "completed", createdAt });
    const git = fakeGit({
      runs: { "release.yml": [run(3, "2026-11-24T10:30:00Z"), run(2, "2026-11-17T10:30:00Z"), run(1, "2026-11-10T10:30:00Z")] },
      jobs: { 1: [{ name: "resolve", conclusion: "success" }, { name: "release", conclusion: "skipped" }], 2: [{ name: "release", conclusion: "skipped" }], 3: [{ name: "release", conclusion: "skipped" }] },
    });
    const d = skippedStreakService(ctx.db, { gitHosts: git, gitToken: async () => "tok" });
    const found = await d.find(clock, ctx.companyId);
    expect(found.map((c) => c.subject)).toEqual([expect.stringContaining("weekly Release job")]);
    await ctx.ledgerOf({ "skipped-streak": d }).pass();
    expect((await ctx.faultCards())[0]!.forAgentId).toBe(ctx.rm.id);
    // One of the three released: no streak.
    const git2 = fakeGit({ runs: { "release.yml": [run(3, "2026-11-24T10:30:00Z"), run(2, "2026-11-17T10:30:00Z"), run(1, "2026-11-10T10:30:00Z")] }, jobs: { 1: [{ name: "release", conclusion: "skipped" }], 2: [{ name: "release", conclusion: "success" }], 3: [{ name: "release", conclusion: "skipped" }] } });
    expect(await skippedStreakService(ctx.db, { gitHosts: git2, gitToken: async () => "tok" }).find(clock, ctx.companyId)).toEqual([]);
  });
});

describe("push-loopback (D5)", () => {
  let server: http.Server;
  let url: string;
  let state: { stored: Set<string>; readStatus: number; nextId: number; lastAuth: string | null; reads: number; topics: string[]; onlyTopic: string | null; needToken: string | null };
  beforeEach(async () => {
    state = { stored: new Set(), readStatus: 200, nextId: 0, lastAuth: null, reads: 0, topics: [], onlyTopic: null, needToken: null };
    server = http.createServer((req, res) => {
      if (req.method === "POST") {
        req.resume();
        const id = `msg${++state.nextId}`;
        state.stored.add(id);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ id, event: "message", topic: "owner" }));
      }
      state.reads++;
      state.lastAuth = String(req.headers.authorization ?? "");
      const u = new URL(req.url!, "http://x");
      const topic = u.pathname.split("/")[1] ?? "";
      state.topics.push(topic);
      const id = u.searchParams.get("id");
      if (state.readStatus !== 200 || (state.needToken && state.lastAuth !== `Bearer ${state.needToken}`)) {
        res.statusCode = state.readStatus !== 200 ? state.readStatus : 403;
        return res.end("denied");
      }
      res.end(id && state.stored.has(id) && (!state.onlyTopic || topic === state.onlyTopic) ? `${JSON.stringify({ id, event: "message", topic })}\n` : "");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
  const det = (target: { url: string; topic: string; token: string | null } | null = { url, topic: "owner", token: "secret" }) => pushLoopbackService(ctx.db, { ntfy: async () => target });

  it("the push path hands ntfy's message id to the ledger (notifications.ts), for every push", async () => {
    await ctx.db.insert(settings).values({ key: "notifications", value: { ntfy: { url, topic: "owner", tokenSecretId: null } } });
    const d = det();
    const notes = notificationsService(ctx.db, { reveal: async () => null, now: () => clock });
    notes.setPushSentHook((id, at) => d.recordSent(id, at));
    expect(await notes.pushPlain({ title: "Hello", body: "A test push", link: "#/x" })).toBe(true);
    expect((await d.state()).pushes).toEqual([{ id: "msg1", sentAt: clock.toISOString(), result: "pending", server: url, topic: "owner" }]);
  });

  it("two pushes the server accepted but cannot read back 2 minutes later raise one fault, using the publish token; a found push closes it", async () => {
    const d = det();
    for (const id of ["gone1", "gone2"]) await d.recordSent(id, clock);
    ctx.advance(1);
    expect(await d.find(clock, ctx.companyId)).toEqual([]); // under 2 minutes: not read yet
    expect(state.reads).toBe(0);
    ctx.advance(1.5);
    const found = await d.find(clock, ctx.companyId);
    expect(found).toHaveLength(1);
    expect(state.lastAuth).toBe("Bearer secret");
    const ledger = ctx.ledgerOf({ "push-loopback": d });
    await ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.forAgentId).toBe(ctx.infra.id);
    expect(cards[0]!.question).toContain("does not show whether the phone got them");
    // The next push is stored and found: the closer says it is over.
    state.stored.add("ok3");
    await d.recordSent("ok3", clock);
    ctx.advance(3);
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    expect(await ledger.metReason("push-loopback", "push", {}, ctx.companyId)).toBe("the newest push was found on the push service");
  });

  it("one missing push between found ones is not a streak", async () => {
    const d = det();
    state.stored.add("a");
    state.stored.add("c");
    for (const id of ["a", "b", "c"]) await d.recordSent(id, clock);
    ctx.advance(3);
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    expect((await d.state()).pushes.map((p) => p.result)).toEqual(["found", "missing", "found"]);
  });

  it("a read that is refused (401/403) turns the kind off for that server and says so once; no fault", async () => {
    const d = det();
    state.readStatus = 403;
    for (const id of ["x1", "x2", "x3"]) await d.recordSent(id, clock);
    ctx.advance(3);
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    expect((await d.state()).cantRead).toMatchObject({ status: 403, server: url });
    const readsAfterFirst = state.reads;
    ctx.advance(3);
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    expect(state.reads).toBe(readsAfterFirst); // not asked again while it is the same server
    const stored = JSON.stringify((await ctx.db.select().from(settings).where(eq(settings.key, PUSH_LOOPBACK_KEY)))[0]!.value);
    expect(stored).not.toContain("secret"); // only a fingerprint of the token is kept, never the token
    // The owner replaces the bad token on the same server: the next pass reads again, finds the pushes and ends the "can't read" state.
    state.readStatus = 200;
    state.needToken = "fixed";
    for (const id of ["x1", "x2", "x3"]) state.stored.add(id);
    expect(await det({ url, topic: "owner", token: "fixed" }).find(clock, ctx.companyId)).toEqual([]);
    expect(state.reads).toBeGreaterThan(readsAfterFirst);
    const after = await det().state();
    expect(after.cantRead).toBeUndefined();
    expect(after.pushes.map((p) => p.result)).toEqual(["found", "found", "found"]);
    // The old token, refused again, turns it off again.
    state.stored.add("x4");
    await det({ url, topic: "owner", token: "fixed" }).recordSent("x4", clock);
    ctx.advance(3);
    state.needToken = "other";
    expect(await det({ url, topic: "owner", token: "fixed" }).find(clock, ctx.companyId)).toEqual([]);
    expect((await det().state()).cantRead).toMatchObject({ status: 403, server: url });
  });

  it("two pushes accepted at the same moment are both kept (the stored list is changed under a row lock, not overwritten)", async () => {
    const d = det();
    await Promise.all(["first", "second", "third"].map((id) => d.recordSent(id, clock)));
    expect((await d.state()).pushes.map((p) => p.id).sort()).toEqual(["first", "second", "third"]);
    // Settling the pushes while another is recorded keeps that push too.
    for (const id of ["first", "second"]) state.stored.add(id);
    ctx.advance(3);
    await Promise.all([d.find(clock, ctx.companyId), d.recordSent("fourth", clock)]);
    const s = await d.state();
    expect(s.pushes.map((p) => `${p.id}:${p.result}`).sort()).toEqual(["first:found", "fourth:pending", "second:found", "third:missing"]);
  });

  it("a push is read back from the topic that accepted it, even after the topic is changed; one from a server we no longer hold a token for is dropped, not judged", async () => {
    state.onlyTopic = "old-topic";
    const before = det({ url, topic: "old-topic", token: "secret" });
    for (const id of ["one", "two"]) {
      state.stored.add(id);
      await before.recordSent(id, clock);
    }
    ctx.advance(3);
    const after = det({ url, topic: "new-topic", token: "secret" });
    expect(await after.find(clock, ctx.companyId)).toEqual([]); // both are still on the old topic: found there, no fault
    expect(state.topics).toEqual(["old-topic", "old-topic"]);
    expect((await after.state()).pushes.map((p) => p.result)).toEqual(["found", "found"]);
    // A push that another server took is not read with this server's token.
    await before.recordSent("elsewhere", clock);
    ctx.advance(3);
    const reads = state.reads;
    expect(await det({ url: `${url}/other`, topic: "owner", token: null }).find(clock, ctx.companyId)).toEqual([]);
    expect(state.reads).toBe(reads);
    expect((await after.state()).pushes.map((p) => p.result)).toEqual(["found", "found", "dropped"]);
  });

  it("a push older than six hours is dropped without a read: the push service does not keep messages for ever", async () => {
    const d = det();
    await d.recordSent("old", clock);
    ctx.advance(7 * 60);
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    expect(state.reads).toBe(0);
    expect((await d.state()).pushes.map((p) => p.result)).toEqual(["dropped"]);
  });

  it("is off when phone push is not set up, and a server that does not answer leaves the push pending (no verdict)", async () => {
    const d = det(null);
    await d.recordSent("p1", clock);
    ctx.advance(5);
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    const dead = det({ url: "http://127.0.0.1:9", topic: "owner", token: null });
    expect(await dead.find(clock, ctx.companyId)).toEqual([]);
    expect((await dead.state()).pushes[0]!.result).toBe("pending");
  });
});

describe("worker-not-connected (D6)", () => {
  const det = (online: (id: string) => boolean, since: () => Date) => workerWatchService(ctx.db, { online, sinceStart: since });

  it("an enabled machine that never connected is a fault after 10 minutes; connected, turned off or removed is not", async () => {
    const [w] = await ctx.db.insert(checkWorkers).values({ name: "Spare box", tokenHash: "h1", createdAt: clock }).returning();
    let online = false;
    const d = det((id) => online && id === w!.id, () => new Date(clock.getTime() - 60 * MIN));
    ctx.advance(9);
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    ctx.advance(2);
    const found = await d.find(clock, ctx.companyId);
    expect(found).toHaveLength(1);
    expect(found[0]!.ref).toMatchObject({ name: "Spare box", never: true });
    const ledger = ctx.ledgerOf({ "worker-not-connected": d });
    await ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('"Spare box"');
    expect(cards[0]!.question).toContain("never connected");
    expect(await d.met(w!.id, {}, ctx.companyId, clock)).toBeNull();
    online = true;
    expect(await d.met(w!.id, {}, ctx.companyId, clock)).toBe("that check machine is connected");
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    online = false;
    await ctx.db.update(checkWorkers).set({ enabled: false }).where(eq(checkWorkers.id, w!.id));
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    expect(await d.met(w!.id, {}, ctx.companyId, clock)).toBe("that check machine was turned off");
  });

  it("a machine that connected last week and is connected now is fine whatever last_seen_at says; one gone offline 10 minutes ago is not", async () => {
    const old = new Date(clock.getTime() - 7 * 24 * 60 * MIN);
    const [w] = await ctx.db.insert(checkWorkers).values({ name: "Long runner", tokenHash: "h2", createdAt: old, lastSeenAt: old }).returning();
    const d = det((id) => id === w!.id, () => new Date(clock.getTime() - 60 * MIN));
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    const offline = det(() => false, () => new Date(clock.getTime() - 60 * MIN));
    await ctx.db.update(checkWorkers).set({ lastSeenAt: new Date(clock.getTime() - 15 * MIN) }).where(eq(checkWorkers.id, w!.id));
    const found = await offline.find(clock, ctx.companyId);
    expect(found).toHaveLength(1);
    expect(found[0]!.ref).toMatchObject({ never: false });
  });

  it("a server that has only just started gives every machine 10 minutes to reconnect", async () => {
    const old = new Date(clock.getTime() - 24 * 60 * MIN);
    await ctx.db.insert(checkWorkers).values({ name: "Box", tokenHash: "h3", createdAt: old, lastSeenAt: old });
    const justStarted = new Date(clock.getTime() - 4 * MIN);
    const d = det(() => false, () => justStarted);
    expect(await d.find(clock, ctx.companyId)).toEqual([]);
    ctx.advance(7);
    expect(await d.find(clock, ctx.companyId)).toHaveLength(1);
  });
});

describe("the update faults (C1, C2)", () => {
  const COMMIT = "abcdef0123456789abcdef0123456789abcdef01";
  async function card(result: Record<string, unknown> | null, o: { createdAt?: Date; commit?: string } = {}) {
    const [d] = await ctx.db
      .insert(decisions)
      .values({
        companyId: ctx.companyId,
        kind: "approval",
        question: "Update the server?",
        options: ["Deploy", "Not now"],
        recommendedOption: "Deploy",
        tier: "owner",
        status: "answered",
        createdAt: o.createdAt ?? new Date(clock.getTime() - 20 * MIN),
        context: { type: "self_deploy", target: "server", commit: o.commit ?? COMMIT, fromCommit: "0000000000000000", ...(result ? { result } : {}) },
      })
      .returning();
    return d!;
  }

  it("C1: an update that ended cancelled by something other than the owner's press raises at once, to the infra engineer, keyed on the commit", async () => {
    await card({ result: "cancelled", by: "the deploy watchdog", message: "Gave up waiting", at: clock.toISOString() });
    const ledger = ctx.ledgerOf();
    await ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: ctx.infra.id });
    expect(cards[0]!.question).toContain("abcdef01");
    expect(cards[0]!.question).toContain("the deploy watchdog");
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`update-cancelled:${COMMIT}`);
    // A newer update for the server closes it.
    await card(null, { createdAt: new Date(clock.getTime() + MIN), commit: "ffffffffffffffffffffffffffffffffffffffff" });
    ctx.advance(2);
    await ctx.built.alerts.sweep();
    expect((await ctx.faultCards())[0]!.status).toBe("withdrawn");
  });

  it("C1: the owner's own press (by owner), and an old owner cancel that carries no `by` but the owner's wording, raise nothing", async () => {
    await card({ result: "cancelled", by: "owner", message: "Cancelled by the owner before it was sent", at: clock.toISOString() });
    await card({ result: "cancelled", message: "Cancelled by the owner before it was sent", at: clock.toISOString() }, { commit: "1111111111111111111111111111111111111111" });
    await ctx.ledgerOf().pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("C1: a cancel with no `by` and no owner wording is unattended and raises, keyed on the commit (BOS-3246 adversarial review)", async () => {
    await card({ result: "cancelled", message: "Gave up waiting", at: clock.toISOString() });
    await ctx.ledgerOf().pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("no one recorded");
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`update-cancelled:${COMMIT}`);
  });

  it("C2: a card closed failed or rolled back, with the commit not running and nothing newer started, raises and says how it ended", async () => {
    // Same creation time on all three, so none is "a newer update" of another (that rule is the one the C2 case above ends on).
    await card({ result: "failed", message: "Build failed", at: clock.toISOString() });
    await card({ result: "rolled_back", message: "Rolled back", at: clock.toISOString() }, { commit: "2222222222222222222222222222222222222222" });
    await card({ result: "nothing_new", message: "Nothing new", at: clock.toISOString() }, { commit: "3333333333333333333333333333333333333333" });
    ctx.advance(11);
    await ctx.ledgerOf().pass();
    const questions = (await ctx.faultCards()).map((c) => c.question);
    expect(questions).toHaveLength(2);
    expect(questions.some((q) => q.includes("abcdef01") && q.includes("failed"))).toBe(true);
    expect(questions.some((q) => q.includes("2222222") && q.includes("rolled back"))).toBe(true);
  });

  it("C2: a card closed as deployed whose commit is not running 10 minutes later raises to the owner's rung; running it, or a swap in progress, does not", async () => {
    const closedAt = new Date(clock.getTime());
    await card({ result: "deployed", message: "Deployed", at: closedAt.toISOString() });
    const ledger = ctx.ledgerOf();
    ctx.advance(9); // the old server still answers for a moment after the host says deployed
    await ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1.5);
    await ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.context).toMatchObject({ decisionsKind: "alert:fault_owner" });
    expect(cards[0]!.question).toContain("not on that version");
    // The server is now on that commit: the closer says it is over (BOSSMAN_COMMIT is what this process reports).
    process.env.BOSSMAN_COMMIT = COMMIT;
    try {
      await ctx.built.alerts.sweep();
    } finally {
      delete process.env.BOSSMAN_COMMIT;
    }
    expect((await ctx.faultCards())[0]!.status).toBe("withdrawn");
  });

  it("C2: a server already running the commit when the 10 minutes pass raises nothing", async () => {
    await card({ result: "deployed", message: "Deployed", at: clock.toISOString() });
    ctx.setLive(COMMIT.slice(0, 12));
    ctx.advance(11);
    await ctx.ledgerOf().pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });
});
