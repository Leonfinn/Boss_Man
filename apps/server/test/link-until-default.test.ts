import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

// BOS-3480: one default ("until merged") for every tool that links tickets; an "until done" link to a ticket with an
// after-merge watch of a day or more needs a reason; and a ticket linked "until done" is woken once at the merge.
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
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other" })).json() as { id: string };
  const boss = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Boss" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  return { ...built, db, close, base, co, dev, other, boss, project, req };
}

beforeEach(async () => {
  ctx = await setup();
  await ctx.db.update(agents).set({ role: "manager" }).where(eq(agents.id, ctx.boss.id));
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
  // link_tickets is a tool of the chat session, not of a ticket run: send that one tool there.
  const call = c.callTool.bind(c);
  c.callTool = (async (p: { name: string; arguments?: Record<string, unknown> }) => (p.name === "link_tickets" ? (await chatFor(agentId)).callTool(p) : call(p))) as typeof c.callTool;
  return c;
}
async function chatFor(agentId: string) {
  const runId = randomUUID();
  await ctx.db.insert(runs).values({ id: runId, companyId: ctx.co.company.id, agentId, purpose: "chat", startedAt: new Date() });
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId, runId });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, noCode: true, ...over }).returning())[0]!;
const deps = (blocked: string) => ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked));
const WATCH = [{ text: "No new stuck alerts over 7 days live", after: "merge" as const }];

describe("one default for every tool that links tickets", () => {
  it("link_tickets waits until merged, like create_ticket and update_ticket", async () => {
    const blocker = await mk("Build", { systemState: "in_progress" });
    const waiting = await mk("QA", { systemState: "backlog" });
    const boss = await agentFor(ctx.boss.id);
    const out = textOf(await boss.callTool({ name: "link_tickets", arguments: { ticketId: waiting.id, waitsOnTicketId: blocker.id } }));
    expect(out).toMatch(/until it is merged/);
    expect((await deps(waiting.id)).map((d) => d.until)).toEqual(["merged"]);
  });

  it("the owner's REST route and the services' default agree", async () => {
    const blocker = await mk("Build", { systemState: "in_progress" });
    const waiting = await mk("QA", { systemState: "backlog" });
    const res = await ctx.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: blocker.id });
    expect(res.statusCode).toBe(201);
    expect((await deps(waiting.id)).map((d) => d.until)).toEqual(["merged"]);
  });

  it("a sub-task still makes its parent wait until done: the parent asked for its result", async () => {
    const boss = await agentFor(ctx.boss.id);
    const parent = await mk("Parent", { systemState: "in_progress", assigneeAgentId: ctx.boss.id });
    await boss.callTool({ name: "create_ticket", arguments: { title: "Help with the parent", parent: parent.id, size: 1, noCode: true, project: "Customer app" } });
    expect((await deps(parent.id)).map((d) => d.until)).toEqual(["done"]);
  });
});

describe("until done on a ticket with a long after-merge watch needs a reason", () => {
  it("link_tickets refuses without a reason, accepts with one and keeps it on the link", async () => {
    const blocker = await mk("Build with watch", { systemState: "review", acceptanceCriteria: WATCH, noCode: false });
    const waiting = await mk("Plan", { systemState: "backlog" });
    const boss = await agentFor(ctx.boss.id);
    const refused = textOf(await boss.callTool({ name: "link_tickets", arguments: { ticketId: waiting.id, waitsOnTicketId: blocker.id, until: "done" } }));
    expect(refused).toMatch(/after-merge watch/);
    expect(await deps(waiting.id)).toEqual([]);
    const ok = textOf(await boss.callTool({ name: "link_tickets", arguments: { ticketId: waiting.id, waitsOnTicketId: blocker.id, until: "done", untilReason: "The plan needs the 7-day reading." } }));
    expect(ok).toMatch(/until it is done/);
    const [d] = await deps(waiting.id);
    expect([d!.until, d!.untilReason]).toEqual(["done", "The plan needs the 7-day reading."]);
  });

  it("update_ticket and create_ticket refuse it too, before they write anything", async () => {
    const blocker = await mk("Build with watch", { systemState: "review", acceptanceCriteria: WATCH, noCode: false });
    const waiting = await mk("Plan", { systemState: "backlog" });
    const boss = await agentFor(ctx.boss.id);
    const upd = textOf(await boss.callTool({ name: "update_ticket", arguments: { ticketId: waiting.id, title: "Renamed", waitsOn: { add: [blocker.id], until: "done" }, reason: "Order." } }));
    expect(upd).toMatch(/after-merge watch/);
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, waiting.id)))[0]!.title).toBe("Plan");
    expect(await deps(waiting.id)).toEqual([]);
    const before = (await ctx.db.select().from(tickets).where(eq(tickets.companyId, ctx.co.company.id))).length;
    const created = textOf(await boss.callTool({ name: "create_ticket", arguments: { title: "Follow-up", size: 1, noCode: true, project: "Customer app", waitsOn: blocker.id, waitsOnUntil: "done" } }));
    expect(created).toMatch(/after-merge watch/);
    expect((await ctx.db.select().from(tickets).where(eq(tickets.companyId, ctx.co.company.id))).length).toBe(before);
    const okUpd = textOf(await boss.callTool({ name: "update_ticket", arguments: { ticketId: waiting.id, waitsOn: { add: [blocker.id], until: "done", untilReason: "Needs the reading." }, reason: "Order." } }));
    expect(okUpd).toMatch(/waits on .* until done/);
    expect((await deps(waiting.id))[0]!.untilReason).toBe("Needs the reading.");
  });

  it("is not refused for a ticket with no watch, a plain before-merge criterion, a reported watch or a done ticket", async () => {
    const plain = await mk("Plain", { systemState: "in_progress" });
    const before = await mk("Before merge", { systemState: "in_progress", acceptanceCriteria: ["The page shows X over 7 days"] });
    const reported = await mk("Reported", { systemState: "in_progress", acceptanceCriteria: WATCH, stateNote: "1 pass: no new stuck alerts over 7 days live" });
    const finished = await mk("Finished", { systemState: "done", acceptanceCriteria: WATCH });
    const waiting = await mk("Waiting", { systemState: "backlog" });
    const boss = await agentFor(ctx.boss.id);
    for (const b of [plain, before, reported, finished]) {
      const out = textOf(await boss.callTool({ name: "link_tickets", arguments: { ticketId: waiting.id, waitsOnTicketId: b.id, until: "done" } }));
      expect(out, b.title).toMatch(/until it is done/);
    }
  });

  it("a check ticket for a watch counts as the watch", async () => {
    const build = await mk("Build", { systemState: "done" });
    const check = await mk("Watch for the build", { systemState: "watching", checksTicketId: build.id, checksCriterion: 1, acceptanceCriteria: ["No new stuck alerts over 7 days live"] });
    const waiting = await mk("Plan", { systemState: "backlog" });
    const boss = await agentFor(ctx.boss.id);
    expect(textOf(await boss.callTool({ name: "link_tickets", arguments: { ticketId: waiting.id, waitsOnTicketId: check.id, until: "done" } }))).toMatch(/after-merge watch/);
  });
});

describe("a ticket linked until done is woken once when the blocker merges", () => {
  it("wakes the assignee at the merge, names the reason, and never again", async () => {
    const blocker = await mk("Build with watch", { systemState: "review", acceptanceCriteria: WATCH, noCode: false, assigneeAgentId: ctx.other.id });
    const waiting = await mk("Plan", { systemState: "blocked" });
    const mergedOnly = await mk("Only needs the merge", { systemState: "blocked" });
    const boss = await agentFor(ctx.boss.id);
    await boss.callTool({ name: "link_tickets", arguments: { ticketId: waiting.id, waitsOnTicketId: blocker.id, until: "done", untilReason: "Needs the 7-day reading." } });
    await boss.callTool({ name: "link_tickets", arguments: { ticketId: mergedOnly.id, waitsOnTicketId: blocker.id } });
    await ctx.db.delete(wakes);
    await ctx.db.update(tickets).set({ mergeCommit: "abc1234" }).where(eq(tickets.id, blocker.id));
    await ctx.scheduler.onTicketMerged(blocker.id);
    const forWaiting = await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, waiting.id)));
    expect(forWaiting).toHaveLength(1);
    expect(forWaiting[0]!.reason).toBe("unblocked");
    expect(forWaiting[0]!.note).toMatch(/waits on until done, has merged/);
    expect(forWaiting[0]!.note).toContain("Needs the 7-day reading.");
    expect((await deps(waiting.id))[0]!.doneConfirmWokenAt).not.toBeNull();
    // The until-merged link is released the usual way, not asked about.
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, mergedOnly.id)))[0]!.systemState).toBe("ready");
    expect((await deps(mergedOnly.id))[0]!.doneConfirmWokenAt).toBeNull();
    // A second merge pass (a re-merge, a retry) wakes nobody more for the until-done link.
    await ctx.db.delete(wakes);
    await ctx.scheduler.onTicketMerged(blocker.id);
    expect(await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, waiting.id)))).toHaveLength(0);
    // And it stays put until the blocker is done.
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, waiting.id)))[0]!.systemState).toBe("blocked");
  });

  it("changing the link to merged, as the wake says, releases the ticket", async () => {
    const blocker = await mk("Build", { systemState: "review", assigneeAgentId: ctx.other.id });
    const waiting = await mk("Plan", { systemState: "blocked" });
    const boss = await agentFor(ctx.boss.id);
    await boss.callTool({ name: "link_tickets", arguments: { ticketId: waiting.id, waitsOnTicketId: blocker.id, until: "done" } });
    await ctx.db.update(tickets).set({ mergeCommit: "abc1234" }).where(eq(tickets.id, blocker.id));
    await ctx.scheduler.onTicketMerged(blocker.id);
    await boss.callTool({ name: "update_ticket", arguments: { ticketId: waiting.id, waitsOn: { add: [blocker.id], until: "merged" }, reason: "Only needed the merge." } });
    const [d] = await deps(waiting.id);
    expect([d!.until, d!.untilReason]).toEqual(["merged", null]);
    expect(await ctx.scheduler.releaseIfUnblocked(waiting.id)).toBe(true);
  });
});
