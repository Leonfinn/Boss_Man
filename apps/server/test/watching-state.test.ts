// DR-080 (BOS-3108): merged work waiting on after-merge checks is in its own state, Watching, and Blocked always has a
// named blocker. On the old code: there is no Watching state or column, the sweep doesn't exist, merged rows stay in
// Blocked (the agreement rule fails, and the tickets tool's Blocked count is the Board's Blocked plus every watch), a
// watching ticket with every check reported is left to its assignee, and a failed one is never handed back.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, tickets, workflowColumns } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { openLongWatchChecks } from "../src/services/after-merge-check-tickets.js";
import { WATCHED_CHECK_FAILED_REASON, watchEndSweeps } from "../src/services/event-check-end.js";
import { ensureWatchingColumns, watchingPlan, watchingSweep, watchingViolations } from "../src/services/watching-state.js";

const DAY = 86_400_000;
const BEFORE = "Unit test covers the rule";
const PLAIN = { text: "The board shows the new lane wording", after: "merge" as const };
const DURATION = { text: "Over 3 days live, no new stuck alerts appear", after: "merge" as const };

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, answerBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const clients: Client[] = [];
  ctx = { close: async () => (await Promise.all(clients.map((c) => c.close().catch(() => undefined))), await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (url: string, payload: unknown) => built.app.inject({ method: "POST", url, headers: { cookie }, payload: payload as object });
  const patch = (url: string, payload: unknown) => built.app.inject({ method: "PATCH", url, headers: { cookie }, payload: payload as object });
  const { company } = (await req("/api/companies", { name: "Watch Co" })).json() as { company: { id: string } };
  const dev = (await req(`/api/companies/${company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req(`/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const ticket = async (v: Partial<typeof tickets.$inferInsert>) => (await db.insert(tickets).values({ companyId: company.id, projectId: project.id, title: `Work ${randomUUID().slice(0, 4)}`, assigneeAgentId: dev.id, ...v }).returning())[0]!;
  const merged = (v: Partial<typeof tickets.$inferInsert> = {}) => ticket({ systemState: "blocked", mergeCommit: "a".repeat(40), mergedAt: new Date(Date.now() - DAY), liveAt: new Date(Date.now() - DAY), acceptanceCriteria: [BEFORE, PLAIN] as never, stateNote: "1 pass", ...v });
  const mcp = async () => {
    const token = await issueRunToken(db, { companyId: company.id, agentId: dev.id, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const call = async (c: Client, name: string, args: Record<string, unknown>) => ((await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content[0]?.text ?? "";
  /** The tickets tool's total for one state ("Showing … of N matching tickets"). */
  const toolCount = async (c: Client, state: string) => Number(/of (\d+) matching tickets/.exec(await call(c, "tickets", { action: "find", state }))?.[1]);
  /** The Board's card count in the columns for one state. */
  const boardCount = async (state: string) => (await built.work.board(project.id)).columns.filter((col) => col.systemState === state).reduce((n, col) => n + col.tickets.length, 0);
  const woken: Array<{ agentId: string; reason: string; ticketId: string }> = [];
  const endSweep = (at = new Date()) => watchEndSweeps(db, { now: () => at, notify: async (agentId, i) => void woken.push({ agentId, reason: i.reason, ticketId: i.ticketId }), close: (id, outcome, detail) => built.work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) }) });
  return { db, work: built.work, company, dev, project, row, ticket, merged, mcp, call, toolCount, boardCount, woken, endSweep, req, patch };
}

describe("DR-080: the Watching column", () => {
  it("a new board has Watching right after Blocked; an old board without one gets it there, once", async () => {
    const c = await setup();
    const names = async () => (await c.db.select().from(workflowColumns).where(eq(workflowColumns.projectId, c.project.id))).sort((a, b) => a.position - b.position).map((x) => x.systemState);
    const fresh = await names();
    expect(fresh[fresh.indexOf("blocked") + 1]).toBe("watching");
    // An old board: no Watching column.
    await c.db.delete(workflowColumns).where(and(eq(workflowColumns.projectId, c.project.id), eq(workflowColumns.systemState, "watching")));
    expect(await names()).not.toContain("watching");
    expect(await ensureWatchingColumns(c.db)).toBe(1);
    const fixed = await names();
    expect(fixed[fixed.indexOf("blocked") + 1]).toBe("watching");
    const positions = (await c.db.select().from(workflowColumns).where(eq(workflowColumns.projectId, c.project.id))).map((x) => x.position).sort((a, b) => a - b);
    expect(new Set(positions).size).toBe(positions.length);
    expect(await ensureWatchingColumns(c.db)).toBe(0);
  });
});

describe("DR-080: the sweep moves today's rows, and the agreement rule holds", () => {
  it("merged watches and checks of merged builds move to Watching, a merged ticket with nothing left to watch goes back to its assignee, real waits stay; a re-run does nothing", async () => {
    const c = await setup();
    const blockedWatch = await c.merged();
    const progressWatch = await c.merged({ systemState: "in_progress" });
    const failed = await c.merged({ stateNote: "1 pass. 2 fail: the lane still says Merged" });
    const reported = await c.merged({ stateNote: "1 pass. 2 pass: the lane shows the new wording" });
    const build = await c.merged({ systemState: "done", outcome: "completed", stateNote: "1 pass. 2 pass: seen" });
    const check = await c.ticket({ systemState: "blocked", checksTicketId: build.id, checksCriterion: 2, acceptanceCriteria: [PLAIN.text] as never, noCode: true });
    const unmergedBuild = await c.ticket({ systemState: "review", acceptanceCriteria: [BEFORE, PLAIN] as never });
    const realWait = await c.ticket({ systemState: "blocked", checksTicketId: unmergedBuild.id, checksCriterion: 2, acceptanceCriteria: [PLAIN.text] as never, noCode: true });
    const plain = await c.ticket({ systemState: "blocked", blockedUntil: new Date(Date.now() + DAY), blockedUntilReason: "the vendor answers tomorrow" });

    // The old rows break the rule, and the tool counts every watch as Blocked.
    expect((await watchingViolations(c.db, c.company.id)).sort()).toEqual([blockedWatch.id, failed.id, reported.id, check.id].sort());
    const plan = await watchingPlan(c.db);
    expect(plan.counts.get(c.company.id)).toEqual({ before: { blocked: 6, in_progress: 1, watching: 0 }, after: { blocked: 2, in_progress: 2, watching: 3 } });

    expect(await watchingSweep(c.db)).toBe(5);
    const states = async () => Object.fromEntries(await Promise.all(Object.entries({ blockedWatch, progressWatch, failed, reported, check, realWait, plain, build }).map(async ([k, t]) => [k, (await c.row(t.id)).systemState])));
    expect(await states()).toEqual({ blockedWatch: "watching", progressWatch: "watching", failed: "in_progress", reported: "in_progress", check: "watching", realWait: "blocked", plain: "blocked", build: "done" });
    expect(await watchingViolations(c.db, c.company.id)).toEqual([]);
    const [moved] = await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "watching_moved")));
    expect(moved!.summary).toContain("Blocked 6 → 2, In progress 1 → 2, Watching 0 → 3");
    // A re-run finds nothing.
    expect(await watchingSweep(c.db)).toBe(0);
    expect(await states()).toMatchObject({ blockedWatch: "watching", failed: "in_progress", realWait: "blocked" });

    // The agreement: the tickets tool and the Board give the same Blocked and Watching counts.
    const agent = await c.mcp();
    expect(await c.toolCount(agent, "blocked")).toBe(2);
    expect(await c.boardCount("blocked")).toBe(2);
    expect(await c.toolCount(agent, "watching")).toBe(3);
    expect(await c.boardCount("watching")).toBe(3);
  });

  it("a check ticket Boss Man opens on a merged, live build starts in Watching, and its agent can't move it to Blocked", async () => {
    const c = await setup();
    // In Watching, as closeAfterMerge leaves it (after-merge-criteria.test.ts).
    const build = await c.merged({ systemState: "watching", acceptanceCriteria: [BEFORE, DURATION] as never });
    const [made] = await openLongWatchChecks(c.db, c.work, build.id, { byAgentId: null });
    expect((await c.row(made!.id)).systemState).toBe("watching");
    expect(await watchingViolations(c.db, c.company.id)).toEqual([]);
    const agent = await c.mcp();
    const reply = await c.call(agent, "set_ticket_state", { ticketId: made!.id, state: "blocked", summary: "Waiting.", blocked_until: new Date(Date.now() + DAY).toISOString(), blocked_reason: "the watch" });
    expect(reply).toMatch(/has merged \(or the build it checks has\)/);
    expect((await c.row(made!.id)).systemState).toBe("watching");
  });
});

describe("DR-080: the owner's moves follow the same rule", () => {
  it("the owner can't move merged work into Blocked or other work into Watching, by the state route, the bulk move or a Board drag", async () => {
    const c = await setup();
    const watching = await c.merged({ systemState: "watching" });
    const plain = await c.ticket({ systemState: "in_progress" });
    const toState = await c.req(`/api/tickets/${watching.id}/state`, { state: "blocked" });
    expect(toState.statusCode).toBe(422);
    expect(toState.body).toMatch(/goes in Watching, not Blocked/);
    expect((await c.req(`/api/tickets/${plain.id}/state`, { state: "watching" })).body).toMatch(/Watching is only for merged work/);
    const bulk = (await c.req("/api/tickets/bulk", { ids: [watching.id], action: { type: "move", state: "blocked" } })).json() as { refused: Array<{ reason: string }> };
    expect(bulk.refused.map((r) => r.reason)).toEqual([expect.stringMatching(/not Blocked/)]);
    const blockedCol = (await c.db.select().from(workflowColumns).where(and(eq(workflowColumns.projectId, c.project.id), eq(workflowColumns.systemState, "blocked"))))[0]!;
    const drag = await c.patch(`/api/tickets/${watching.id}`, { columnId: blockedCol.id });
    expect(drag.statusCode).toBe(422);
    expect([(await c.row(watching.id)).systemState, (await c.row(plain.id)).systemState]).toEqual(["watching", "in_progress"]);
    // A real wait is still the owner's call.
    expect((await c.req(`/api/tickets/${plain.id}/state`, { state: "blocked" })).statusCode).toBe(200);
  });

  it("the refusal of Blocked from the board is today's sentence with no decision number (BOS-3646)", async () => {
    const c = await setup();
    const watching = await c.merged({ systemState: "watching" });
    const plain = await c.ticket({ systemState: "in_progress" });
    const toBlocked = await c.req(`/api/tickets/${watching.id}/state`, { state: "blocked" });
    expect(toBlocked.statusCode).toBe(422);
    expect(toBlocked.body).toContain("This ticket has merged (or the build it checks has), so it goes in Watching, not Blocked: Boss Man closes it when its after-merge checks are reported, or at the watch end.");
    expect(toBlocked.body).not.toMatch(/DR-\d+|BOS-\d+/);
    const toWatching = await c.req(`/api/tickets/${plain.id}/state`, { state: "watching" });
    expect(toWatching.body).toContain("Watching is only for merged work with after-merge checks still to report, or a check of a merged build; this ticket is neither.");
    expect(toWatching.body).not.toMatch(/DR-\d+|BOS-\d+/);
  });
});

describe("DR-080: Watching empties by itself", () => {
  it("every after-merge check reported closes it; a failed one goes back to In progress and wakes the assignee once", async () => {
    const c = await setup();
    const passed = await c.merged({ systemState: "watching", stateNote: "1 pass. 2 pass: the lane shows the new wording" });
    const failed = await c.merged({ systemState: "watching", stateNote: "1 pass. 2 fail: the lane still says Merged" });
    const open = await c.merged({ systemState: "watching" });
    await c.endSweep();
    const p = await c.row(passed.id);
    expect([p.systemState, p.outcome]).toEqual(["done", "completed"]);
    expect((await c.row(failed.id)).systemState).toBe("in_progress");
    expect((await c.row(open.id)).systemState).toBe("watching");
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCHED_CHECK_FAILED_REASON, ticketId: failed.id }]);
    await c.endSweep();
    expect(c.woken).toHaveLength(1);
    // The sweep never puts the failed one back in Watching.
    await watchingSweep(c.db);
    expect((await c.row(failed.id)).systemState).toBe("in_progress");
  });
});
