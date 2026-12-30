// BOS-4386: marking a ticket as the fix for the merge check starts it. On 17 Dec the fix for main (BOS-4381) was marked while it
// sat in Backlog, so its assignee was never woken, and the red banner on Decisions said "nobody is working on it" for hours while
// the CEO told the owner merges were fine. Now the mark moves Backlog to Ready, wakes the assignee at once (over their other
// work), tells the CEO, and the CEO's brief carries the banner's own words.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, reviewRequests, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { agentWipHold, jumpsLimits } from "../src/services/agent-wip.js";
import { MERGE_FIX_MARKED_REASON, startIdleMergeFixes, startMergeCheckFix } from "../src/services/merge-check-fix.js";
import { lineBannerText } from "../src/services/merge-line-health.js";
import { serverStatusSummary } from "../src/services/server-status.js";
import { wakeClass } from "../src/services/wake-classes.js";

let ctx: Awaited<ReturnType<typeof setup>>;
const clients: Client[] = [];

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  await db.update(companies).set({ ticketPrefix: "BOS" }).where(eq(companies.id, co.company.id));
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Kit" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Fix main CI", number: 4381, systemState: "backlog", assigneeAgentId: dev.id, ...patch }).returning())[0]!;
  return { ...built, db, close, base, req, co, dev, project, ticket };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

async function agentFor(agentId: string) {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const wakesFor = async (agentId: string) => (await ctx.db.select().from(wakes)).filter((w) => w.agentId === agentId);

describe("marking a ticket as the merge-check fix starts it (BOS-4386)", () => {
  it("a fix marked while in Backlog goes to Ready and its assignee is woken at once", async () => {
    const t = await ctx.ticket();
    const ceo = await agentFor(ctx.co.ceo.id);
    const out = textOf(await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, fixesMergeCheck: true, reason: "Main is red: this is the fix." } }));
    expect(out).toMatch(/moved from Backlog to Ready/);
    expect(out).toMatch(/Kit was woken to start it now/);
    const after = await row(t.id);
    expect(after.fixesMergeCheck).toBe(true);
    expect(after.systemState).toBe("ready");
    // On the old code the ticket stayed in Backlog and no wake was queued for Kit: this is the 17 Dec fault.
    const kit = (await wakesFor(ctx.dev.id)).filter((w) => w.ticketId === t.id);
    expect(kit).toHaveLength(1);
    expect(kit[0]).toMatchObject({ reason: "assigned", priority: 3 });
    expect(kit[0]!.note).toMatch(/marked as the fix for the merge check/);
  });

  it("a fix already in progress is left where it is and nobody is woken", async () => {
    const t = await ctx.ticket({ systemState: "in_progress" });
    const ceo = await agentFor(ctx.co.ceo.id);
    const out = textOf(await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, fixesMergeCheck: true, reason: "Main is red: this is the fix." } }));
    expect(out).not.toMatch(/woken/);
    expect((await row(t.id)).systemState).toBe("in_progress");
    expect((await wakesFor(ctx.dev.id)).filter((w) => w.ticketId === t.id)).toHaveLength(0);
  });

  it("clearing the mark moves nothing and wakes nobody", async () => {
    const t = await ctx.ticket({ fixesMergeCheck: true });
    const ceo = await agentFor(ctx.co.ceo.id);
    await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, fixesMergeCheck: false, reason: "Not the fix after all." } });
    expect((await row(t.id)).systemState).toBe("backlog");
    expect((await wakesFor(ctx.dev.id)).filter((w) => w.ticketId === t.id)).toHaveLength(0);
  });

  describe("startMergeCheckFix, called by someone who is not the CEO", () => {
    const sent: Array<{ agentId: string; reason: string; ticketId?: string | null; priority?: number; note: string }> = [];
    const wake = async (agentId: string, w: { reason: string; note: string; ticketId?: string | null; priority?: number }) => {
      sent.push({ agentId, ...w });
    };
    beforeEach(() => {
      sent.length = 0;
    });

    it("wakes the assignee and the CEO, each once, with high priority", async () => {
      const t = await ctx.ticket();
      await ctx.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, t.id));
      const said = await startMergeCheckFix(ctx.db, wake, { ticketId: t.id, byAgentId: null, runId: null });
      expect(said).toBe("It is marked as the fix, moved from Backlog to Ready, Kit was woken to start it now and the CEO was told.");
      expect(sent.map((s) => [s.agentId, s.reason, s.priority])).toEqual([
        [ctx.dev.id, "assigned", 3],
        [ctx.co.ceo.id, MERGE_FIX_MARKED_REASON, 3],
      ]);
      expect(sent[1]!.note).toMatch(/Kit was woken to start it\./);
    });

    it("with nobody assigned: nothing moves, the CEO is told to assign it", async () => {
      const t = await ctx.ticket({ assigneeAgentId: null });
      const said = await startMergeCheckFix(ctx.db, wake, { ticketId: t.id, byAgentId: null, runId: null });
      expect(said).toMatch(/nobody is assigned/);
      expect((await row(t.id)).systemState).toBe("backlog");
      expect(sent.map((s) => [s.agentId, s.reason])).toEqual([[ctx.co.ceo.id, MERGE_FIX_MARKED_REASON]]);
    });

    it("with a paused assignee: the CEO is told, the paused agent is not woken", async () => {
      const t = await ctx.ticket();
      await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
      const said = await startMergeCheckFix(ctx.db, wake, { ticketId: t.id, byAgentId: null, runId: null });
      expect(said).toMatch(/Kit is paused/);
      expect(sent.map((s) => s.agentId)).toEqual([ctx.co.ceo.id]);
    });

    it("the new wake reason is a waiting-class one, so the CEO's wake is never dropped", () => {
      expect(wakeClass(MERGE_FIX_MARKED_REASON)).toBe("waiting");
    });
  });

  describe("the sweep starts a marked fix nothing else covers (Brains)", () => {
    const sent: Array<{ agentId: string; reason: string }> = [];
    const wake = async (agentId: string, w: { reason: string }) => {
      sent.push({ agentId, reason: w.reason });
    };
    beforeEach(() => {
      sent.length = 0;
    });
    const NOW = new Date();

    it("a fix created already marked in Backlog, and one sent back to Backlog, are moved to Ready and woken", async () => {
      const created = await ctx.ticket({ fixesMergeCheck: true });
      const sentBack = await ctx.ticket({ number: 4382, fixesMergeCheck: true, systemState: "ready" });
      expect(await startIdleMergeFixes(ctx.db, wake, NOW)).toBe(2);
      expect((await row(created.id)).systemState).toBe("ready");
      expect(sent.filter((s) => s.agentId === ctx.dev.id)).toHaveLength(2);
      expect(sent.filter((s) => s.agentId === ctx.co.ceo.id && s.reason === MERGE_FIX_MARKED_REASON)).toHaveLength(2);
      expect((await row(sentBack.id)).systemState).toBe("ready");
    });

    it("leaves alone a fix with a live run, a recent start, no assignee, no mark or past Ready", async () => {
      const running = await ctx.ticket({ fixesMergeCheck: true });
      await ctx.db.insert(runs).values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: running.id, startedAt: NOW });
      const lately = await ctx.ticket({ number: 4382, fixesMergeCheck: true });
      await ctx.db.insert(wakes).values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: lately.id, reason: "assigned", status: "launched", priority: 3, createdAt: new Date(NOW.getTime() - 60_000) });
      await ctx.ticket({ number: 4383, fixesMergeCheck: true, assigneeAgentId: null });
      await ctx.ticket({ number: 4384 });
      await ctx.ticket({ number: 4385, fixesMergeCheck: true, systemState: "in_progress" });
      expect(await startIdleMergeFixes(ctx.db, wake, NOW)).toBe(0);
      expect(sent.filter((s) => s.agentId === ctx.dev.id)).toEqual([]);
      // A start sent over 15 minutes ago is sent again.
      expect(await startIdleMergeFixes(ctx.db, wake, new Date(NOW.getTime() + 20 * 60_000))).toBe(1);
    });
  });

  // Round 1 of the reviews: the sweep woke the CEO every 15 minutes for as long as a fix could not start (96 times a day).
  describe("wakes over a simulated 24 hours of sweep passes", () => {
    const START = Date.now();
    /** A pass every 5 minutes (finer than the 15-minute spacing). `taken`: the status the assignee's wake is left in. */
    async function day(taken: "queued" | "launched", from = 0) {
      const sent: Array<{ agentId: string; reason: string }> = [];
      for (let minute = from; minute < from + 24 * 60; minute += 5) {
        const at = new Date(START + minute * 60_000);
        await startIdleMergeFixes(ctx.db, async (agentId, w) => {
          sent.push({ agentId, reason: w.reason });
          await ctx.db.insert(wakes).values({ companyId: ctx.co.company.id, agentId, ticketId: w.ticketId, reason: w.reason, status: agentId === ctx.dev.id ? taken : "launched", createdAt: at });
        }, at);
      }
      return { ceo: sent.filter((s) => s.agentId === ctx.co.ceo.id).length, kit: sent.filter((s) => s.agentId === ctx.dev.id).length };
    }

    it("a paused assignee: the CEO hears once and the assignee is not woken", async () => {
      await ctx.ticket({ fixesMergeCheck: true });
      await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
      expect(await day("queued")).toEqual({ ceo: 1, kit: 0 });
    });

    it("a busy assignee whose wake stays queued: one wake each", async () => {
      await ctx.ticket({ fixesMergeCheck: true });
      expect(await day("queued")).toEqual({ ceo: 1, kit: 1 });
    });

    it("an assignee whose wakes are taken but never start a run is woken three times a day, the CEO once", async () => {
      await ctx.ticket({ fixesMergeCheck: true });
      expect(await day("launched")).toEqual({ ceo: 1, kit: 3 });
    });

    it("a fix that waits on another ticket: not moved, the assignee not woken, the CEO told once; started when the link clears", async () => {
      const blocker = await ctx.ticket({ number: 4300, title: "Runner image", systemState: "in_progress" });
      const fix = await ctx.ticket({ fixesMergeCheck: true });
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: fix.id, blockerTicketId: blocker.id });
      expect(await day("queued")).toEqual({ ceo: 1, kit: 0 });
      expect((await row(fix.id)).systemState).toBe("backlog");
      await ctx.db.delete(ticketDependencies);
      expect(await day("queued", 24 * 60)).toEqual({ ceo: 1, kit: 1 });
      expect((await row(fix.id)).systemState).toBe("ready");
    });

    it("a fix parked until a later date is left alone, the CEO told once; it starts once the date has passed", async () => {
      const t = await ctx.ticket({ fixesMergeCheck: true, blockedUntil: new Date(START + 5 * 24 * 60 * 60_000), blockedUntilReason: "Waiting for the upstream release" });
      expect(await day("queued")).toEqual({ ceo: 1, kit: 0 });
      expect((await row(t.id)).systemState).toBe("backlog");
      expect(await day("queued", 5 * 24 * 60)).toEqual({ ceo: 1, kit: 1 });
      expect(await row(t.id)).toMatchObject({ systemState: "ready", blockedUntil: null, blockedUntilReason: null });
    });

    it("nobody assigned: the CEO hears once", async () => {
      await ctx.ticket({ fixesMergeCheck: true, assigneeAgentId: null });
      expect(await day("queued")).toEqual({ ceo: 1, kit: 0 });
    });

    it("the CEO who made the mark is not told again by the sweep; clearing the mark makes the next one news", async () => {
      const t = await ctx.ticket();
      await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
      const ceo = await agentFor(ctx.co.ceo.id);
      const mark = (fixesMergeCheck: boolean) => ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, fixesMergeCheck, reason: "Main is red: this is the fix." } });
      await mark(true);
      expect(await day("queued")).toEqual({ ceo: 0, kit: 0 });
      await mark(false);
      await ctx.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, t.id));
      expect(await day("queued", 24 * 60)).toEqual({ ceo: 1, kit: 0 });
    });
  });

  describe("the reply says what really happened", () => {
    const sent: string[] = [];
    const wake = async (agentId: string) => {
      sent.push(agentId);
    };
    beforeEach(() => {
      sent.length = 0;
    });
    const mark = (ticketId: string, byAgentId: string | null = null) => startMergeCheckFix(ctx.db, wake, { ticketId, byAgentId, runId: null });

    it("a link added in the same update_ticket call holds the start", async () => {
      const blocker = await ctx.ticket({ number: 4300, title: "Runner image", systemState: "in_progress" });
      const t = await ctx.ticket();
      const ceo = await agentFor(ctx.co.ceo.id);
      const out = textOf(await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, fixesMergeCheck: true, waitsOn: { add: [blocker.id] }, reason: "Main is red: this is the fix." } }));
      expect(out).toMatch(/it waits on BOS-4300, so Kit was not woken/);
      expect((await row(t.id)).systemState).toBe("backlog");
      expect((await wakesFor(ctx.dev.id)).filter((w) => w.ticketId === t.id)).toHaveLength(0);
    });

    it("the assignee who made the mark is told to start it, not that they were woken", async () => {
      const t = await ctx.ticket({ fixesMergeCheck: true });
      expect(await mark(t.id, ctx.dev.id)).toBe("It is marked as the fix, moved from Backlog to Ready, and you are its assignee, so no wake was sent: start it now.");
      expect(sent).toEqual([ctx.co.ceo.id]);
    });

    it("an assignee running another ticket starts it when that run ends", async () => {
      const other = await ctx.ticket({ number: 4300, title: "Something else", systemState: "in_progress" });
      await ctx.db.insert(runs).values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: other.id, startedAt: new Date() });
      const t = await ctx.ticket({ fixesMergeCheck: true });
      expect(await mark(t.id)).toBe("It is marked as the fix, moved from Backlog to Ready, Kit was woken and starts it when their run on BOS-4300 ends and the CEO was told.");
    });

    it("marking a parked ticket by hand starts it, clears the date and says so", async () => {
      const t = await ctx.ticket({ fixesMergeCheck: true, blockedUntil: new Date(Date.now() + 5 * 24 * 60 * 60_000) });
      expect(await mark(t.id)).toBe("It is marked as the fix, moved from Backlog to Ready, Kit was woken to start it now and the CEO was told. Its park date was cleared.");
      expect(await row(t.id)).toMatchObject({ systemState: "ready", blockedUntil: null });
    });

    it("a Blocked fix: nobody is woken and the CEO is told", async () => {
      const t = await ctx.ticket({ fixesMergeCheck: true, systemState: "blocked" });
      expect(await mark(t.id)).toMatch(/it is Blocked, so Kit was not woken/);
      expect(sent).toEqual([ctx.co.ceo.id]);
    });
  });

  it("the fix starts over the agent's other work: the mark skips the 'Next up' wait an ordinary start has", async () => {
    const other = await ctx.ticket({ number: 4300, title: "Something else", systemState: "in_progress" });
    await ctx.db.insert(runs).values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: other.id, startedAt: new Date() });
    const plain = await ctx.ticket({ systemState: "ready" });
    // Old code: the fix is held as Kit's "Next up" behind the ticket Kit is running, so it waits for that run to finish.
    expect((await agentWipHold(ctx.db, plain)).hold?.scope).toBe("next_up");
    const marked = (await ctx.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, plain.id)).returning())[0]!;
    expect((await agentWipHold(ctx.db, marked)).hold).toBeNull();
    const none = { urgent: false, fixesLive: null, keptMarkBy: null };
    expect(jumpsLimits({ ...none, fixesMergeCheck: true })).toBe(true);
    expect(jumpsLimits({ ...none, urgent: true, keptMarkBy: "ceo" })).toBe(true);
    // BOS-4466: an urgent mark that neither the owner nor the CEO made jumps nothing.
    expect(jumpsLimits({ ...none, urgent: true })).toBe(false);
    expect(jumpsLimits(none)).toBe(false);
  });

  describe("with the assignee's work in hand full (BOS-4466)", () => {
    beforeEach(async () => {
      for (const n of [1, 2, 3, 4]) await ctx.ticket({ number: 6000 + n, title: `In hand ${n}`, systemState: "review" });
    });
    const markAs = async (agentId: string, ticketId: string, fixesMergeCheck = true) =>
      textOf(await (await agentFor(agentId)).callTool({ name: "update_ticket", arguments: { ticketId, fixesMergeCheck, reason: "Main is red: this is the fix." } }));

    it("the CEO's mark takes a kept place, so the fix starts; clearing it gives the place back", async () => {
      const t = await ctx.ticket();
      expect(await markAs(ctx.co.ceo.id, t.id)).toMatch(/Kit was woken to start it now/);
      expect((await row(t.id)).keptMarkBy).toBe("ceo");
      expect((await agentWipHold(ctx.db, await row(t.id))).hold).toBeNull();
      await markAs(ctx.co.ceo.id, t.id, false);
      expect((await row(t.id)).keptMarkBy).toBeNull();
      expect((await agentWipHold(ctx.db, await row(t.id))).hold?.scope).toBe("in_hand");
    });

    it("a manager's mark takes no kept place: nobody is woken and the CEO is told why", async () => {
      const lead = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/agents`, { name: "Rex" })).json() as { id: string };
      await ctx.db.update(agents).set({ role: "manager" }).where(eq(agents.id, lead.id));
      const t = await ctx.ticket();
      expect(await markAs(lead.id, t.id)).toMatch(/Kit was not woken\. Waiting: Kit has 4 tickets in hand \(limit 4\)/);
      expect((await row(t.id)).keptMarkBy).toBeNull();
      expect((await wakesFor(ctx.dev.id)).filter((w) => w.ticketId === t.id)).toHaveLength(0);
      const ceo = (await wakesFor(ctx.co.ceo.id)).filter((w) => w.ticketId === t.id);
      expect(ceo).toHaveLength(1);
      expect(ceo[0]!.note).toMatch(/work-in-hand limit holds it.*If you mark it urgent yourself, it may take a kept place\./s);
      // The CEO's own mark then starts it.
      expect(await markAs(ctx.co.ceo.id, t.id)).toMatch(/Kit was woken to start it now/);
    });
  });
});

describe("the CEO's brief carries the banner the owner sees (BOS-4386)", () => {
  it("a stalled fix: the brief has the banner's own words, with who has it and no 'nobody is working on it'", async () => {
    const fix = await ctx.ticket({ systemState: "ready", fixesMergeCheck: true });
    for (const [n, title] of [[1, "Held one"], [2, "Held two"]] as const) {
      const t = await ctx.ticket({ number: 5000 + n, title, systemState: "review" });
      await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", round: 1, status: "approved" });
    }
    const view = (await ctx.req("GET", `/api/companies/${ctx.co.company.id}/merge-queue`)).json() as { line: Parameters<typeof lineBannerText>[0] };
    expect(view.line).toMatchObject({ state: "stuck", cause: "fix_stalled" });
    const banner = lineBannerText(view.line, (iso) => `${new Date(iso).toISOString().slice(11, 16)} UTC`)!;
    expect(banner).toMatch(/^Merges are stuck: The fix for main, BOS-4381, has stalled\. /);
    expect(banner).toMatch(/Kit has it but has not started a run on it yet/);
    expect(banner).not.toMatch(/nobody is working on it/);
    const brief = ((await ctx.req("GET", `/api/companies/${ctx.co.company.id}/brief`)).json() as { markdown: string }).markdown;
    expect(brief).toContain(`Merge queue, the banner the owner sees (say nothing about merges that this contradicts): ${banner}`);
    // server_status (summary and whole) carries the same sentence.
    const status = await ctx.serverStatus.status(ctx.co.company.id);
    expect(status.mergeLineBanner).toBe(banner);
    expect(serverStatusSummary(status).mergeLineBanner).toBe(banner);
    // Once Kit's run starts, both say who has it and since when.
    const startedAt = new Date(Date.now() - 5 * 60_000);
    await ctx.db.insert(runs).values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: fix.id, startedAt });
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, fix.id));
    const after = ((await ctx.req("GET", `/api/companies/${ctx.co.company.id}/brief`)).json() as { markdown: string }).markdown;
    expect(after).toMatch(/Merges are held: .*BOS-4381 \(being fixed by Kit \(started /);
    expect(after).toContain(`(started ${startedAt.toISOString().slice(11, 16)} UTC)`);
    expect(after).not.toMatch(/nobody is working on it/);
  });

  it("a paused assignee: the banner says so", async () => {
    await ctx.ticket({ systemState: "ready", fixesMergeCheck: true });
    for (const n of [1, 2]) {
      const t = await ctx.ticket({ number: 5000 + n, title: `Held ${n}`, systemState: "review" });
      await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", round: 1, status: "approved" });
    }
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
    const status = await ctx.serverStatus.status(ctx.co.company.id);
    expect(status.mergeLineBanner).toContain("Kit has it but is paused, so nobody will start it");
  });

  it("a parked fix: the banner names the date, not an agent about to start", async () => {
    const until = new Date(Date.now() + 5 * 24 * 60 * 60_000);
    await ctx.ticket({ fixesMergeCheck: true, blockedUntil: until });
    for (const n of [1, 2]) {
      const t = await ctx.ticket({ number: 5000 + n, title: `Held ${n}`, systemState: "review" });
      await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", round: 1, status: "approved" });
    }
    const status = await ctx.serverStatus.status(ctx.co.company.id);
    expect(status.mergeLineBanner).toContain(`it is parked until ${until.toISOString().slice(0, 16).replace("T", " ")} UTC, so nobody will start it before then`);
    expect(status.mergeLineBanner).not.toContain("has not started a run");
  });

  it("a healthy line adds no merge-queue banner line to the brief", async () => {
    const brief = ((await ctx.req("GET", `/api/companies/${ctx.co.company.id}/brief`)).json() as { markdown: string }).markdown;
    expect(brief).not.toMatch(/the banner the owner sees/);
  });
});
