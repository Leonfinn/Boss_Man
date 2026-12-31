// BOS-2686: the feature release rule, one ordered table (syncFeature), and the go-live calls that make it run.
//   1. declined: unchanged.
//   2. every delivery ticket done and live: released.
//   3. released, and a delivery ticket open: in progress (a follow-up never reopens it).
//   4. a delivery ticket open (in progress, in review, blocked, ready or backlog): in progress.
//   5. otherwise: unchanged.
// A delivery ticket is one on the feature that nobody filed as a follow-up; follow-ups (handed on from another ticket,
// so they have a parent) and plan/design tickets are not delivery. A ticket created after the feature first went live
// is still delivery (BOS-2835), so open fix tickets hold it and reopens a manual In progress.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, features, notifications, runners, runs, settings, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { feedbackService, isDeliveryTicket, liveBaselineOf } from "../src/services/feedback.js";

let server: Awaited<ReturnType<typeof boot>>;

async function boot() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  return { built, db, close, base, cookie, companies: 0 };
}

/**
 * A fresh company per test. `own: true` gives a company that puts its own work live (its merges wait for its CEO's
 * mark); the default is the home company, whose merges go live with the Boss Man server update.
 */
async function setup(opts: { own?: boolean } = {}) {
  const { built, db, base, cookie } = server;
  const clients: Client[] = [];
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const n = ++server.companies;
  const co = (await req("POST", "/api/companies", { name: `Release Co ${n}` })).json() as { company: { id: string }; ceo: { id: string } };
  if (!opts.own) await db.update(companies).set({ createdAt: new Date(Date.UTC(1990, 0, 1) - n * 1000) }).where(eq(companies.id, co.company.id));
  else await db.insert(companies).values({ name: `Home before ${n}`, createdAt: new Date(Date.UTC(1980, 0, 1) - n * 1000) });
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  const feedback = feedbackService(db);
  const feature = async (patch: Record<string, unknown> = {}) => (await db.insert(features).values({ companyId: co.company.id, title: `Feature ${randomUUID().slice(0, 6)}`, status: "planned", ...patch }).returning())[0]!;
  // A ticket dated as if created at `at`. A follow-up has a parent (it was handed on from another ticket).
  const ticket = async (patch: Record<string, unknown> = {}, at = new Date("2026-11-01T00:00:00Z")) => (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Backfill features", systemState: "ready", noCode: true, assigneeAgentId: dev.id, createdAt: at, ...patch }).returning())[0]!;
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const feat = async (id: string) => (await db.select().from(features).where(eq(features.id, id)))[0]!;
  const agent = async (agentId: string) => {
    // BOS-513: a run token works only while its own run row is live, so book the run the token belongs to.
    const runId = randomUUID();
    await db.insert(runs).values({ id: runId, companyId: co.company.id, agentId, purpose: "work" });
    const token = await issueRunToken(db, { companyId: co.company.id, agentId, runId });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const done = async () => void (await Promise.all(clients.map((c) => c.close())));
  return { built, db, req, co, dev, project, reg, feedback, feature, ticket, row, feat, agent, done };
}
type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx;

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
/** Records the commit the server runs, the way release-log does (BOS-284). */
const serverRuns = (commit: string) => ctx.db.insert(settings).values({ key: `live_release:${ctx.co.company.id}`, value: { old: commit, new: commit } }).onConflictDoUpdate({ target: settings.key, set: { value: { old: commit, new: commit } } });
const OLD = "a".repeat(40);
const NEW = "c".repeat(40);

/**
 * A ticket merged as `commit` and nothing more: the stored state a merge leaves (mergeCommit, and the go-live wait a
 * deployment code change gets). The gate itself is exercised in go-live-wait.test.ts; here the rule table is the subject.
 */
async function merged(patch: Record<string, unknown> = {}, at = new Date("2026-11-01T00:00:00Z")) {
  const t = await ctx.ticket({ systemState: "blocked", mergeCommit: NEW, mergedAt: at, touchesRunner: false, goLiveWait: "server", ...patch }, at);
  return t;
}

beforeAll(async () => {
  server = await boot();
}, 120_000);
afterAll(async () => {
  await server.built.app.close();
  await server.close();
});
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.done();
});

describe("the rule table's helpers", () => {
  it("a plan, design or follow-up ticket is never delivery work, and a ticket after the feature was live is still delivery", () => {
    const root = { title: "Dark mode", planFirst: false, parentTicketId: null };
    // A ticket created after the feature first went live is delivery too (BOS-2835): a fix holds the feature open.
    expect(isDeliveryTicket({ ...root, title: "Tidy the copy" })).toBe(true);
    // A follow-up is handed on from another ticket, so it has a parent, whatever its title.
    expect(isDeliveryTicket({ ...root, parentTicketId: randomUUID() })).toBe(false);
    expect(isDeliveryTicket({ ...root, title: "Plan (dark mode)" })).toBe(false);
    expect(isDeliveryTicket({ ...root, title: "Design: the toggle" })).toBe(false);
    // BOS-3632: a plan-first ticket is ordinary work that had its plan approved first, so it delivers like any other.
    expect(isDeliveryTicket({ ...root, planFirst: true })).toBe(true);
    expect(isDeliveryTicket({ ...root, planFirst: true, title: "Tidy the copy" })).toBe(true);
    // The baseline is the earliest go-live among delivery tickets, and plan tickets don't count.
    const early = { ...root, liveAt: new Date("2026-11-05T00:00:00Z"), liveMarkedAt: null };
    const late = { ...root, title: "Tidy the copy", liveAt: new Date("2026-11-15T00:00:00Z"), liveMarkedAt: null };
    expect(liveBaselineOf([early, late])).toEqual(new Date("2026-11-05T00:00:00Z"));
    expect(liveBaselineOf([{ ...early, liveAt: null, liveMarkedAt: new Date("2026-11-06T00:00:00Z") }])).toEqual(new Date("2026-11-06T00:00:00Z"));
    // A follow-up's go-live doesn't set the feature's baseline.
    expect(liveBaselineOf([{ ...early, liveAt: null, liveMarkedAt: null }, { ...late, parentTicketId: randomUUID(), liveAt: new Date("2026-11-15T00:00:00Z") }])).toBeNull();
  });
});

describe("syncFeature: the ordered rule table", () => {
  it("rule 1: a declined feature is never touched", async () => {
    const f = await ctx.feature({ status: "declined" });
    await ctx.ticket({ featureId: f.id, systemState: "done" });
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("declined");
  });

  it("rule 2: released when every delivery ticket is done and live", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature();
    const a = await merged({ featureId: f.id, systemState: "done" });
    await merged({ featureId: f.id, systemState: "done" });
    const u = await ctx.feedback.syncFeature(f.id);
    expect(u?.status).toBe("released");
    expect((await ctx.feat(f.id)).releasedAt).not.toBeNull();
    // The feature's first go-live is recorded as its baseline.
    expect((await ctx.feat(f.id)).liveBaselineAt).not.toBeNull();
    expect(a.id).toBeTruthy();
  });

  it("rule 2: a done ticket that isn't live yet does not release it", async () => {
    await serverRuns(OLD);
    const f = await ctx.feature();
    await merged({ featureId: f.id, systemState: "done" });
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("planned");
    // The server runs it: released.
    await serverRuns(NEW);
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
  });

  it("rule 3: a follow-up filed on a released feature leaves it released (regression)", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature();
    const shipped = await merged({ featureId: f.id, systemState: "done" });
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    const baseline = (await ctx.feat(f.id)).liveBaselineAt!;
    expect(baseline).not.toBeNull();
    expect(shipped.liveAt ?? shipped.mergedAt).toBeTruthy();
    // A follow-up handed on from the shipped ticket (it has a parent), in progress.
    await ctx.feedback.syncFeature(f.id);
    const late = await ctx.ticket({ featureId: f.id, systemState: "in_progress", parentTicketId: shipped.id, createdAt: new Date(baseline.getTime() + 86_400_000) });
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("released");
    expect(late.featureId).toBe(f.id);
  });

  it("rule 3: a 27/28 feature whose one open ticket is a follow-up shows released (regression)", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature();
    for (let i = 0; i < 26; i++) await merged({ featureId: f.id, systemState: "done" }, new Date(Date.UTC(2026, 10, 1, i)));
    const last = await merged({ featureId: f.id, systemState: "done" }, new Date(Date.UTC(2026, 10, 2)));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    const baseline = (await ctx.feat(f.id)).liveBaselineAt!;
    // 27 of 28 done; the 28th is a follow-up handed on from a shipped ticket, still in Ready.
    await ctx.ticket({ featureId: f.id, systemState: "ready", parentTicketId: last.id, createdAt: new Date(baseline.getTime() + 3_600_000) });
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("released");
  });

  it("BOS-2835: fix tickets filed after a feature went live keep it In progress, release it only once live, and a manual In progress stands", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature();
    // Florence's case: three review tickets done and live, so the feature releases.
    const reviews = [await merged({ featureId: f.id, systemState: "done" }, new Date(Date.UTC(2026, 10, 1, 9))), await merged({ featureId: f.id, systemState: "done" }, new Date(Date.UTC(2026, 10, 1, 10))), await merged({ featureId: f.id, systemState: "done" }, new Date(Date.UTC(2026, 10, 1, 11)))];
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    const baseline = (await ctx.feat(f.id)).liveBaselineAt!;
    // New fix tickets filed after it went live (after the baseline), still open.
    const after = new Date(baseline.getTime() + 86_400_000);
    const fix = await ctx.ticket({ featureId: f.id, title: "Setup wizard asks what the team works on", systemState: "in_progress", createdAt: after });
    await ctx.ticket({ featureId: f.id, title: "Never leave a first task stuck", systemState: "blocked", createdAt: after });
    // Filing them reopens the released feature: it is not released while they are open.
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("in_progress");
    expect((await ctx.feat(f.id)).status).not.toBe("released");
    // A manual In progress is not undone by another ticket event while the fix is open (the re-release bug).
    await ctx.db.update(features).set({ status: "in_progress" }).where(eq(features.id, f.id));
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, fix.id));
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    // Once every fix is done and live, it releases again.
    await ctx.db.update(tickets).set({ systemState: "done", mergeCommit: NEW, mergedAt: new Date(), goLiveWait: null }).where(eq(tickets.featureId, f.id));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    expect(reviews.every((r) => r.featureId === f.id)).toBe(true);
  });

  it("rule 4: a plan ticket alone does not move a planned feature to in progress (regression)", async () => {
    const f = await ctx.feature({ status: "planned" });
    await ctx.ticket({ featureId: f.id, title: "Plan (dark mode)", planFirst: true, systemState: "in_progress" });
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("planned");
    // A real delivery ticket in progress does move it.
    await ctx.ticket({ featureId: f.id, systemState: "in_progress" });
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("in_progress");
  });

  it("BOS-3632 cause 1: a plan-first ticket is delivery, so on its own it starts the feature and releases it", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "planned" });
    // BOS-3494's shape: the only ticket had its plan approved first (planFirst true) and a plain title, so it counted as
    // delivery work, not a plan-only ticket.
    const t = await merged({ featureId: f.id, systemState: "in_progress", planFirst: true, touchesRunner: false, goLiveWait: null, noCode: false });
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("in_progress");
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t.id));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
  });

  it("rule 4: delivery work in review or blocked moves a considering feature to in progress; rule 5 leaves it alone otherwise", async () => {
    const f = await ctx.feature({ status: "considering" });
    await ctx.ticket({ featureId: f.id, systemState: "review" });
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("in_progress");
    // BOS-2893: a Blocked delivery ticket is open work too.
    const b = await ctx.feature({ status: "considering" });
    await ctx.ticket({ featureId: b.id, systemState: "blocked" });
    expect((await ctx.feedback.syncFeature(b.id))?.status).toBe("in_progress");
    // An open delivery ticket that is only Ready (rule 5) leaves an in-progress feature as it is.
    const g = await ctx.feature({ status: "in_progress" });
    await ctx.ticket({ featureId: g.id, systemState: "ready" });
    expect(await ctx.feedback.syncFeature(g.id)).toBeNull();
    expect((await ctx.feat(g.id)).status).toBe("in_progress");
  });

  it("BOS-2893: a Blocked, unmerged delivery ticket keeps the feature In progress, never Released", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "planned" });
    // One no-code research ticket, done: on its own that releases the feature (rule 2).
    await ctx.ticket({ featureId: f.id, systemState: "done", mergeCommit: null });
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    // Florence's case (feature review 8): a build ticket attached, Blocked on an owner card, merged but not live yet
    // (the server still runs OLD). The feature must reopen and stay open.
    await serverRuns(OLD);
    const t = await ctx.ticket({ featureId: f.id, systemState: "blocked", mergeCommit: NEW, mergedAt: new Date(), goLiveWait: "server", touchesRunner: false, noCode: false });
    expect(await ctx.feedback.ticketLive(await ctx.row(t.id), await ctx.feat(f.id))).toBe(false);
    // The sync after the attach (the event path the bug was seen on) reopens it and keeps it open.
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("in_progress");
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    // A later sync leaves it open, not Released again.
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
  });

  it("BOS-2893: an open ticket that is Blocked but already merged and live still releases the feature", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "in_progress" });
    // A ticket that went live first, so the feature has a baseline, plus a later build ticket merged and live whose
    // move to done was lost (still Blocked): both are done work, so the feature releases as today (BOS-2686's rule).
    await merged({ featureId: f.id, systemState: "done", touchesRunner: false, noCode: false }, new Date("2026-10-01T00:00:00Z"));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    const t = await merged({ featureId: f.id, systemState: "blocked", touchesRunner: false, noCode: false }, new Date("2026-10-02T00:00:00Z"));
    expect(await ctx.feedback.ticketLive(await ctx.row(t.id), await ctx.feat(f.id))).toBe(true);
    // Reopen by hand, then sync: the merged-and-live open ticket does not hold it back.
    await ctx.db.update(features).set({ status: "in_progress" }).where(eq(features.id, f.id));
    const u = await ctx.feedback.syncFeature(f.id);
    expect(u?.status ?? (await ctx.feat(f.id)).status).toBe("released");
    expect((await ctx.feat(f.id)).status).toBe("released");
    expect(t.systemState).toBe("blocked");
  });

  it("BOS-2893: other features keep today's status; only one with a Blocked, unmerged ticket changes", async () => {
    await serverRuns(NEW);
    // A released feature whose work is all live, an in-progress one, a planned one with only a Backlog ticket, a declined one.
    const live = await ctx.feature();
    await merged({ featureId: live.id, systemState: "done", noCode: false });
    expect((await ctx.feedback.syncFeature(live.id))?.status).toBe("released");
    const doing = await ctx.feature({ status: "in_progress" });
    await ctx.ticket({ featureId: doing.id, systemState: "ready" });
    const planned = await ctx.feature({ status: "planned" });
    await ctx.ticket({ featureId: planned.id, systemState: "backlog" });
    const declined = await ctx.feature({ status: "declined" });
    await ctx.ticket({ featureId: declined.id, systemState: "blocked" });
    expect((await ctx.feedback.syncFeature(planned.id))?.status).toBeUndefined();
    const before = await Promise.all([live, doing, planned, declined].map(async (f) => (await ctx.feat(f.id)).status));
    expect(before).toEqual(["released", "in_progress", "planned", "declined"]);
    // The BOS-2884 case on its own: a feature whose one done ticket has not gone live (the server never ran it) and a
    // Blocked, unmerged build ticket must stay In progress, never Released.
    const blocked = await ctx.feature({ status: "in_progress" });
    await ctx.ticket({ featureId: blocked.id, systemState: "done", mergeCommit: NEW, mergedAt: new Date(), goLiveWait: "server", touchesRunner: false, noCode: false }, new Date("2026-10-01T00:00:00Z"));
    await ctx.ticket({ featureId: blocked.id, systemState: "blocked", mergeCommit: NEW, mergedAt: new Date(), goLiveWait: "server", noCode: false }, new Date("2026-10-01T00:00:00Z"));
    expect(await ctx.feedback.syncFeature(blocked.id)).toBeNull();
    expect((await ctx.feat(blocked.id)).status).toBe("in_progress");
    // A fresh sync leaves the others alone.
    for (const f of [live, doing, planned, declined, blocked]) await ctx.feedback.syncFeature(f.id);
    const after = await Promise.all([live, doing, planned, declined].map(async (f) => (await ctx.feat(f.id)).status));
    expect(after).toEqual(before);
    expect((await ctx.feat(blocked.id)).status).toBe("in_progress");
  });

  it("rule 2 + 3: an open delivery ticket keeps a released feature in progress", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature();
    await merged({ featureId: f.id, systemState: "done" });
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    const baseline = (await ctx.feat(f.id)).liveBaselineAt!;
    // A ticket from before it went live is still open (a real delivery promise): it reopens it.
    const early = await ctx.ticket({ featureId: f.id, systemState: "in_progress", createdAt: new Date(baseline.getTime() - 86_400_000) });
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("in_progress");
    // Once that one is done and live too, released again.
    await ctx.db.update(tickets).set({ systemState: "done", mergeCommit: NEW, mergedAt: new Date(), goLiveWait: null }).where(eq(tickets.id, early.id));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
  });

  // BOS-3301: the feature was "closed" (released) about once a minute. The cause was a Watching ticket whose
  // `progressHead` — a branch-head marker the sweep maintains, not a ticket move — was read, written or cleared
  // between sweeps, flipping the feature between released and in progress. Delivery must ride on the tickets, so a
  // sweep-maintained head on a Watching/Blocked/Ready ticket no longer counts as new work, and two syncs over the
  // same data leave it alone.
  it("BOS-3301: a Watching ticket's moving branch-head marker never flips a released feature, and a second sync changes nothing", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature();
    const shipped = await merged({ featureId: f.id, systemState: "done" }, new Date("2026-10-01T00:00:00Z"));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    // A later merged-and-live build, moved back to Watching for its after-merge check.
    const watch = await merged({ featureId: f.id, systemState: "watching", touchesRunner: false, noCode: false }, new Date("2026-10-02T00:00:00Z"));
    const status = async () => (await ctx.feat(f.id)).status;
    expect(await status()).toBe("released");
    // The sweep reads the branch head, then loses it, exactly as it can between passes: the feature must not move.
    for (const head of ["d".repeat(40), null, NEW, null]) {
      await ctx.db.update(tickets).set({ progressHead: head }).where(eq(tickets.id, watch.id));
      expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
      expect(await status()).toBe("released");
      // Run over the same data again: the second sync changes nothing.
      expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
      expect(await status()).toBe("released");
    }
    expect(shipped.systemState).toBe("done");
  });

  it("BOS-3301: a merged ticket being built again (Review) whose head moved on still holds the feature open (BOS-2893 kept)", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature();
    await merged({ featureId: f.id, systemState: "done" }, new Date("2026-10-01T00:00:00Z"));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    // Reopened for more work: back in Review with a new commit past the merge.
    const again = await merged({ featureId: f.id, systemState: "review", touchesRunner: false, noCode: false }, new Date("2026-10-02T00:00:00Z"));
    await ctx.db.update(tickets).set({ progressHead: "d".repeat(40) }).where(eq(tickets.id, again.id));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("in_progress");
    // Two syncs over that data: the second changes nothing.
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
  });
});

describe("the merge/ticket events keep the table up to date", () => {
  it("a ticket moving to done on an unreleased feature releases it through the app's own hook", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "in_progress" });
    const t = await ctx.ticket({ featureId: f.id, systemState: "review", mergeCommit: NEW, mergedAt: new Date(), goLiveWait: null, noCode: false });
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { state: "done" });
    expect((await ctx.feat(f.id)).status).toBe("released");
  });

  it("BOS-3632: a status set by hand holds across the sweep until a delivery ticket is added or changes state after it", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "planned" });
    const doneAt = new Date(Date.now() - 60 * 60_000);
    const t = await merged({ featureId: f.id, systemState: "done", touchesRunner: false, goLiveWait: null }, doneAt);
    await ctx.db.update(tickets).set({ createdAt: doneAt, stateChangedAt: doneAt }).where(eq(tickets.id, t.id));
    // The sweep releases a feature that was merely left behind, with its one note.
    await ctx.built.sweeps.run();
    expect((await ctx.feat(f.id)).status).toBe("released");
    const notes = () => ctx.db.select().from(notifications).where(eq(notifications.title, `Released: ${f.title}`));
    expect(await notes()).toHaveLength(1);
    // Reopening it by hand stands: neither a direct sync nor the next sweep releases it again or sends another note.
    const reopened = (await ctx.req("PATCH", `/api/features/${f.id}`, { status: "in_progress" })).json();
    expect(reopened.status).toBe("in_progress");
    expect(reopened.releasedAt).toBeNull();
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    await ctx.req("POST", "/api/sweep");
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    expect(await notes()).toHaveLength(1);
    // A delivery ticket added after the hand change, done and live, lets the rule release it again.
    const laterAt = new Date(Date.now() + 60_000);
    const t2 = await merged({ featureId: f.id, systemState: "done", touchesRunner: false, goLiveWait: null }, laterAt);
    await ctx.db.update(tickets).set({ createdAt: laterAt, stateChangedAt: laterAt }).where(eq(tickets.id, t2.id));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
  });

  it("BOS-3632: a feature set to Planned by hand stays Planned while its delivery ticket is blocked, until the ticket changes state", async () => {
    const f = await ctx.feature({ status: "in_progress" });
    const old = new Date(Date.now() - 60 * 60_000);
    const t = await ctx.ticket({ featureId: f.id, systemState: "blocked" });
    await ctx.db.update(tickets).set({ createdAt: old, stateChangedAt: old }).where(eq(tickets.id, t.id));
    await ctx.req("PATCH", `/api/features/${f.id}`, { status: "planned" });
    await ctx.req("POST", "/api/sweep");
    expect((await ctx.feat(f.id)).status).toBe("planned");
    // Once the ticket changes state after the hand change, the rule works again.
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { state: "review" });
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
  });

  it("BOS-3632: a ticket going live lifts a hand-set hold, so a finished feature is still released", async () => {
    await serverRuns(OLD);
    const f = await ctx.feature({ status: "planned" });
    const oldAt = new Date(Date.now() - 2 * 60 * 60_000);
    const t = await merged({ featureId: f.id, systemState: "done", touchesRunner: false, goLiveWait: "server", noCode: false }, oldAt);
    await ctx.db.update(tickets).set({ createdAt: oldAt, stateChangedAt: oldAt }).where(eq(tickets.id, t.id));
    // Someone sets the feature In progress by hand after the ticket's last change; the hold keeps it In progress.
    expect((await ctx.req("PATCH", `/api/features/${f.id}`, { status: "in_progress" })).json().status).toBe("in_progress");
    // Place the hand change in the past, still after the ticket's last change, so the go-live that follows is later.
    await ctx.db.update(features).set({ statusSetAt: new Date(Date.now() - 10_000) }).where(eq(features.id, f.id));
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    // The merge goes live: the go-live is after the hand change, so the hold lifts and the rule releases the feature.
    await serverRuns(NEW);
    await server.built.review.releaseGoLiveWaiters(ctx.co.company.id);
    expect((await ctx.row(t.id)).liveAt).not.toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("released");
  });

  it("BOS-3632: linking an existing ticket lifts a hand-set hold", async () => {
    const f = await ctx.feature({ status: "in_progress" });
    const oldAt = new Date(Date.now() - 2 * 60 * 60_000);
    const t = await ctx.ticket({ systemState: "review" }, oldAt);
    await ctx.db.update(tickets).set({ createdAt: oldAt, stateChangedAt: oldAt }).where(eq(tickets.id, t.id));
    expect((await ctx.req("PATCH", `/api/features/${f.id}`, { status: "planned" })).json().status).toBe("planned");
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
    // Linking an existing ticket changes neither its createdAt nor stateChangedAt: the link itself lifts the hold.
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { featureId: f.id });
    expect((await ctx.feat(f.id)).statusSetAt).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
  });

  it("BOS-3632: a Plan ticket created on a feature reopened by hand does not lift the hold", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "planned" });
    const doneAt = new Date(Date.now() - 2 * 60 * 60_000);
    const t = await merged({ featureId: f.id, systemState: "done", touchesRunner: false, goLiveWait: null }, doneAt);
    await ctx.db.update(tickets).set({ createdAt: doneAt, stateChangedAt: doneAt }).where(eq(tickets.id, t.id));
    expect((await ctx.req("PATCH", `/api/features/${f.id}`, { status: "in_progress" })).json().status).toBe("in_progress");
    const res = await ctx.req("POST", `/api/features/${f.id}/tickets`, { projectId: ctx.project.id, title: "Plan (dark mode, round two)" });
    expect(res.statusCode).toBe(201);
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    expect(await ctx.feedback.syncFeature(f.id)).toBeNull();
  });

  it("BOS-3632: linking a Plan ticket to a feature reopened by hand does not lift the hold", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "planned" });
    const doneAt = new Date(Date.now() - 2 * 60 * 60_000);
    const t = await merged({ featureId: f.id, systemState: "done", touchesRunner: false, goLiveWait: null }, doneAt);
    await ctx.db.update(tickets).set({ createdAt: doneAt, stateChangedAt: doneAt }).where(eq(tickets.id, t.id));
    expect((await ctx.req("PATCH", `/api/features/${f.id}`, { status: "in_progress" })).json().status).toBe("in_progress");
    const plan = await ctx.ticket({ title: "Plan (dark mode, round two)", systemState: "ready", noCode: true });
    await ctx.req("PATCH", `/api/tickets/${plan.id}`, { featureId: f.id });
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    expect((await ctx.feat(f.id)).statusSetAt).not.toBeNull();
  });

  it("BOS-3632: linking and retitling a ticket to a Plan title in one write does not lift the hold", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "planned" });
    const doneAt = new Date(Date.now() - 2 * 60 * 60_000);
    const t = await merged({ featureId: f.id, systemState: "done", touchesRunner: false, goLiveWait: null }, doneAt);
    await ctx.db.update(tickets).set({ createdAt: doneAt, stateChangedAt: doneAt }).where(eq(tickets.id, t.id));
    expect((await ctx.req("PATCH", `/api/features/${f.id}`, { status: "in_progress" })).json().status).toBe("in_progress");
    const other = await ctx.ticket({ title: "Backfill features", systemState: "ready", noCode: true });
    await ctx.req("PATCH", `/api/tickets/${other.id}`, { featureId: f.id, title: "Plan (dark mode, round two)" });
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    expect((await ctx.feat(f.id)).statusSetAt).not.toBeNull();
  });

  it("BOS-3632: Create task on an idea feature moves it to Planned without a hand-set hold", async () => {
    const f = await ctx.feature({ status: "idea" });
    const res = await ctx.req("POST", `/api/features/${f.id}/tickets`, { projectId: ctx.project.id });
    expect(res.statusCode).toBe(201);
    const t = res.json();
    expect((await ctx.feat(f.id)).status).toBe("planned");
    expect((await ctx.feat(f.id)).statusSetAt).toBeNull();
    // The rule still moves it when its ticket starts, so nothing holds it.
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { state: "in_progress" });
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
  });

  it("BOS-3632: the sweep works out every open feature again, so one left behind is corrected without a one-off script", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "planned" });
    // The state a go-live event can leave behind: the delivery ticket is done and live, but nothing re-checked the feature.
    await merged({ featureId: f.id, systemState: "done", touchesRunner: false, goLiveWait: null, noCode: false });
    expect((await ctx.feat(f.id)).status).toBe("planned");
    await ctx.req("POST", "/api/sweep");
    expect((await ctx.feat(f.id)).status).toBe("released");
    // And a Planned feature with a delivery ticket in review is set In progress by the same pass.
    const g = await ctx.feature({ status: "planned" });
    await ctx.ticket({ featureId: g.id, systemState: "review", noCode: false });
    await ctx.req("POST", "/api/sweep");
    expect((await ctx.feat(g.id)).status).toBe("in_progress");
  });
});

// BOS-4193: a ticket with no after-merge checks closes as done at merge, before its code runs, so the move that would
// have released its feature happened too early. A later server update must re-run the release rule for the feature.
describe("BOS-4193: a server update re-checks the features it puts live", () => {
  it("a last ticket that closed at merge releases its feature when a later server update runs its code", async () => {
    const f = await ctx.feature({ status: "in_progress" });
    // Closed at merge: done, merged, no after-merge checks, so it never had a go-live wait.
    await merged({ featureId: f.id, systemState: "done", goLiveWait: null });
    // The server still runs OLD when it closed: the feature stays In progress.
    await ctx.built.releaseLog.note(ctx.co.company.id, OLD);
    await ctx.built.releaseLog.releaseManagerWakes("deployed");
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    // A later server update puts the merge live; its go-live pass re-checks the feature.
    await ctx.built.releaseLog.note(ctx.co.company.id, NEW, OLD);
    await ctx.built.releaseLog.releaseManagerWakes("deployed");
    expect((await ctx.feat(f.id)).status).toBe("released");
  });

  it("a done ticket that is merged but not yet live keeps its feature In progress", async () => {
    const f = await ctx.feature({ status: "in_progress" });
    await merged({ featureId: f.id, systemState: "done", goLiveWait: null });
    await ctx.built.releaseLog.note(ctx.co.company.id, OLD);
    await ctx.built.releaseLog.releaseManagerWakes("deployed");
    // The release re-check runs again over the same data and must not release it.
    await ctx.feedback.syncLiveFeatures(ctx.co.company.id);
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
  });

  it("a cancelled delivery ticket counts as finished, but an all-cancelled feature is not released", async () => {
    await serverRuns(NEW);
    const f = await ctx.feature({ status: "in_progress" });
    await merged({ featureId: f.id, systemState: "done" });
    await merged({ featureId: f.id, systemState: "done", outcome: "cancelled" });
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
    // Every delivery ticket cancelled delivered nothing: the feature is not released by it.
    const g = await ctx.feature({ status: "in_progress" });
    await merged({ featureId: g.id, systemState: "done", outcome: "cancelled" });
    expect(await ctx.feedback.syncFeature(g.id)).toBeNull();
    expect((await ctx.feat(g.id)).status).toBe("in_progress");
  });
});

describe("the go-live hook (this company puts its own work live)", () => {
  beforeEach(async () => {
    ctx = await setup({ own: true });
  });

  it("the CEO marking a merge live releases the feature its ticket delivers", async () => {
    const ceo = await ctx.agent(ctx.co.ceo.id);
    const f = await ctx.feature({ status: "in_progress" });
    const t = await ctx.ticket({ featureId: f.id, systemState: "blocked", mergeCommit: NEW, mergedAt: new Date(), touchesRunner: false, goLiveWait: "own", noCode: false });
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    const out = textOf(await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, markLive: "Their release script put it live", reason: "It is live" } }));
    expect(out).toContain("Marked live");
    // The ticket is not done yet, so the feature waits for it to close (rule 4 keeps it), but it is now live.
    expect((await ctx.row(t.id)).liveMarkedAt).not.toBeNull();
    // BOS-2893: the baseline is recorded with the release, not while the feature is only in progress.
    expect((await ctx.feat(f.id)).liveBaselineAt).toBeNull();
    // Once the ticket is done, the feature's release rule sees it live without another go-live event.
    await ctx.db.update(tickets).set({ systemState: "done", goLiveWait: null }).where(eq(tickets.id, t.id));
    expect((await ctx.feedback.syncFeature(f.id))?.status).toBe("released");
  });
});

describe("BOS-3632 cause 5: the sweep puts a feature left behind right", () => {
  it("a pass of the sweep releases a feature whose done, live ticket no event ever re-checked", async () => {
    const f = await ctx.feature({ status: "in_progress" });
    // BOS-3513's shape: the ticket was auto-done at merge with no after-merge checks, and its merge went live before
    // anything re-checked the feature. Nothing moves the ticket now, so only the sweep's own pass can put it right.
    await ctx.ticket({ featureId: f.id, systemState: "done", mergeCommit: NEW, mergedAt: new Date(), touchesRunner: false, goLiveWait: null, noCode: false });
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    await ctx.built.sweeps.run();
    expect((await ctx.feat(f.id)).status).toBe("released");
  });
});

describe("BOS-3632 cause 2: a done ticket going live still re-checks its feature", () => {
  it("releaseGoLiveWaiters releases the go-live wait of a ticket already done and re-checks its feature", async () => {
    const f = await ctx.feature({ status: "in_progress" });
    // BOS-3513's shape: the ticket was already done when its merge went live (closed before go-live). The feature is
    // still unreleased because nothing re-checked it. releaseGoLive used to return early for a done ticket, skipping onLive.
    // The home company keeps no go-live record here, so the wait is satisfiable at once.
    const t = await ctx.ticket({ featureId: f.id, systemState: "done", mergeCommit: NEW, mergedAt: new Date(), touchesRunner: false, goLiveWait: "server", noCode: false });
    expect((await ctx.feat(f.id)).status).toBe("in_progress");
    // The go-live pass the server update and runner hello run.
    await server.built.review.releaseGoLiveWaiters(ctx.co.company.id);
    // The ticket stayed done (no wake for after-merge checks), but its feature was re-checked and released.
    expect((await ctx.row(t.id)).systemState).toBe("done");
    expect((await ctx.row(t.id)).goLiveWait).toBeNull();
    expect((await ctx.feat(f.id)).status).toBe("released");
  });
});
