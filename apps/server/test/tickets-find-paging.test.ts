import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { features, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { registerBoard } from "../src/mcp-board.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const mcp = async (agentId = worker.id) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: "00000000-0000-4000-8000-000000000001" });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  return { ...built, db, close, req, company, ceo, worker, project, mcp };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const split = (t: string) => {
  const i = t.indexOf("\n\n");
  return i < 0 ? { rows: JSON.parse(t) as Array<{ title: string }>, note: "" } : { rows: JSON.parse(t.slice(0, i)) as Array<{ title: string }>, note: t.slice(i + 2) };
};

describe("tickets find paging and assignee (BOS-2262)", () => {
  it("pages by 40 with a total and a continue hint, and filters by assignee name", async () => {
    const c = (ctx = await setup());
    for (let i = 0; i < 43; i++) await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: `Paged ${i}` });
    await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Mine", assigneeAgentId: c.worker.id });
    const client = await c.mcp();
    const call = async (args: Record<string, unknown>) => textOf(await client.callTool({ name: "tickets", arguments: { action: "find", ...args } }));

    const first = split(await call({ q: "Paged" }));
    expect(first.rows).toHaveLength(40);
    expect(first.note).toContain("Showing 1 to 40 of 43");
    expect(first.note).toContain("tickets find offset=40");
    const second = split(await call({ q: "Paged", offset: 40 }));
    expect(second.rows).toHaveLength(3);
    expect(second.note).toContain("Showing 41 to 43 of 43");
    expect(second.note).not.toContain("continue with");
    expect(new Set([...first.rows, ...second.rows].map((r) => r.title)).size).toBe(43);

    // A short first page is the plain list, as before.
    const short = split(await call({ q: "Mine" }));
    expect(short.rows).toHaveLength(1);
    expect(short.note).toBe("Showing 1 to 1 of 1 matching tickets (newest activity first).");
    expect(split(await call({ assignee: "engineer" })).rows.map((r) => r.title)).toEqual(["Mine"]);
    expect(await call({ assignee: "Nobody" })).toContain('No agent called "Nobody"');
    await client.close();
  });

  it("filters by since and noFeature, and shows createdAt and the feature (BOS-2280)", async () => {
    const c = (ctx = await setup());
    const [feat] = await c.db.insert(features).values({ companyId: c.company.id, title: "Search" }).returning({ id: features.id });
    const old = new Date("2026-01-01T00:00:00Z");
    const mk = async (title: string, extra: Partial<typeof tickets.$inferInsert>, n: number) => {
      await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 5000 + n, title, ...extra });
    };
    await mk("OldPlain", { createdAt: old }, 1);
    await mk("OldFeatured", { createdAt: old, featureId: feat!.id }, 2);
    await mk("OldMerged", { createdAt: old, systemState: "done", mergedAt: new Date("2026-11-21T00:00:00Z"), lastActivityAt: new Date("2026-11-21T00:00:00Z") }, 3);
    await mk("OldDoneBefore", { createdAt: old, systemState: "done", mergedAt: old, lastActivityAt: old }, 4);
    await mk("NewPlain", { createdAt: new Date("2026-11-22T00:00:00Z") }, 5);
    const client = await c.mcp();
    const call = async (args: Record<string, unknown>) => textOf(await client.callTool({ name: "tickets", arguments: { action: "find", ...args } }));
    type Row = { title: string; createdAt: string; feature: { id: string; title: string } | null; since?: string[] };
    const rows = (t: string) => (split(t).rows as unknown as Row[]);

    const since = rows(await call({ since: "2026-11-20T00:00:00Z" }));
    expect(since.map((r) => r.title).sort()).toEqual(["NewPlain", "OldMerged"]);
    expect(since.find((r) => r.title === "NewPlain")!.since).toEqual(["created"]);
    expect(since.find((r) => r.title === "OldMerged")!.since).toEqual(["finished"]);

    const noFeat = rows(await call({ noFeature: true, q: "Old" }));
    expect(noFeat.map((r) => r.title).sort()).toEqual(["OldDoneBefore", "OldMerged", "OldPlain"]);
    expect(noFeat[0]!.feature).toBeNull();
    expect(rows(await call({ noFeature: true, since: "2026-11-20T00:00:00Z" })).map((r) => r.title).sort()).toEqual(["NewPlain", "OldMerged"]);

    const featured = rows(await call({ q: "OldFeatured" }));
    expect(featured[0]!.feature).toEqual({ id: feat!.id, title: "Search" });
    expect(featured[0]!.createdAt).toContain("2026-01-01");
    expect(await call({ since: "nonsense" })).toContain("is not a time");
    await client.close();
  });

  it("tickets read and find show Recurring and Urgent only when set (BOS-2548)", async () => {
    const c = (ctx = await setup());
    await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "FlagPlain" });
    await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "FlagBoth" });
    await c.db.update(tickets).set({ recurring: true, urgent: true }).where(eq(tickets.title, "FlagBoth"));
    const client = await c.mcp();
    const find = async (q: string) => split(textOf(await client.callTool({ name: "tickets", arguments: { action: "find", q } }))).rows as unknown as Array<Record<string, unknown> & { id: string }>;
    const plain = (await find("FlagPlain"))[0]!;
    const both = (await find("FlagBoth"))[0]!;
    expect(plain).not.toHaveProperty("recurring");
    expect(plain).not.toHaveProperty("urgent");
    expect(both.recurring).toBe(true);
    expect(both.urgent).toBe(true);
    const read = async (id: string) => textOf(await client.callTool({ name: "tickets", arguments: { action: "read", ticketId: id } }));
    expect(await read(both.id)).toContain("Recurring: yes. Urgent: yes.");
    const plainRead = await read(plain.id);
    expect(plainRead).not.toContain("Recurring: yes");
    expect(plainRead).not.toContain("Urgent: yes");
    await client.close();
  });

  it("tickets find and read show each watching ticket's Board watch end date or 'no end date', and state=watching counts missing dates (BOS-3949)", async () => {
    const c = (ctx = await setup());
    const sha = "a".repeat(40);
    const live = new Date("2026-12-01T12:00:00.000Z");
    const explicitEnd = new Date("2026-12-20T09:30:00.000Z");
    const defaultEnd = new Date(live.getTime() + 14 * 86_400_000);

    const [withDate] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 6001, title: "WatchExplicit", systemState: "watching", mergeCommit: sha, liveAt: live, watchUntil: explicitEnd }).returning();
    const [withDefault] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 6002, title: "WatchDefault", systemState: "watching", mergeCommit: sha, liveAt: live, watchUntil: null }).returning();
    const [checkTicket] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 6003, title: "WatchCheckOfBuild", systemState: "watching", checksTicketId: withDate!.id }).returning();
    const [noDate] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 6004, title: "WatchNoDate", systemState: "watching", mergeCommit: sha, liveAt: null, mergedAt: null, watchUntil: null }).returning();
    const [notWatching] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 6005, title: "NotWatching", systemState: "ready" }).returning();

    // Board cards are the source of truth; tickets find/read must agree with every one of them.
    const boardCards = new Map((await c.work.board(c.project.id)).columns.flatMap((col) => col.tickets).map((t) => [t.id, t]));
    expect(boardCards.get(withDate!.id)?.watchEndsAt).toBe(explicitEnd.toISOString());
    expect(boardCards.get(withDefault!.id)?.watchEndsAt).toBe(defaultEnd.toISOString());
    expect(boardCards.get(checkTicket!.id)?.watchEndsAt).toBe(explicitEnd.toISOString());
    expect(boardCards.get(noDate!.id)?.watchEndsAt).toBeNull();

    const client = await c.mcp();
    const find = async (args: Record<string, unknown>) => split(textOf(await client.callTool({ name: "tickets", arguments: { action: "find", ...args } })));
    const read = async (id: string) => textOf(await client.callTool({ name: "tickets", arguments: { action: "read", ticketId: id } }));

    const watching = await find({ state: "watching" });
    const byId = new Map((watching.rows as unknown as Array<Record<string, unknown> & { id: string }>).map((r) => [r.id, r]));
    expect(byId.get(withDate!.id)?.watchEndsAt).toBe(explicitEnd.toISOString());
    expect(byId.get(withDate!.id)).not.toHaveProperty("watchEndDefault");
    expect(byId.get(withDefault!.id)?.watchEndsAt).toBe(defaultEnd.toISOString());
    expect(byId.get(withDefault!.id)?.watchEndDefault).toBe(true);
    expect(byId.get(checkTicket!.id)?.watchEndsAt).toBe(explicitEnd.toISOString());
    expect(byId.get(checkTicket!.id)).not.toHaveProperty("watchEndDefault");
    expect(byId.get(noDate!.id)?.watchEndsAt).toBe("no end date");
    expect(byId.get(noDate!.id)).not.toHaveProperty("watchEndDefault");
    expect(watching.note).toContain("Watching end dates: 1 of 4 matching watches have no end date (1 uses the 14-day default).");

    // Non-watching tickets omit watchEndsAt, and find without state=watching omits the Watching end dates line.
    const readyFind = await find({ q: "NotWatching" });
    expect((readyFind.rows[0] as Record<string, unknown>)).not.toHaveProperty("watchEndsAt");
    expect(readyFind.note).not.toContain("Watching end dates:");

    // tickets read matches the same watch end for each case.
    expect(await read(withDate!.id)).toContain("Watch ends: 2026-12-20 09:30 UTC.");
    expect(await read(withDate!.id)).not.toContain("14-day default");
    expect(await read(withDefault!.id)).toContain("Watch ends: 2026-12-15 12:00 UTC (14-day default).");
    expect(await read(checkTicket!.id)).toContain("Watch ends: 2026-12-20 09:30 UTC.");
    expect(await read(noDate!.id)).toContain("Watch ends: no end date.");
    expect(await read(notWatching!.id)).not.toContain("Watch ends:");

    // Count covers all matching watching tickets, even beyond the 40-row page size.
    await c.db.insert(tickets).values(
      Array.from({ length: 40 }, (_, i) => ({
        companyId: c.company.id,
        projectId: c.project.id,
        number: 6100 + i,
        title: `ExtraWatch ${i}`,
        systemState: "watching" as const,
        mergeCommit: sha,
        liveAt: null,
        mergedAt: null,
        watchUntil: null,
      })),
    );
    const paged = await find({ state: "watching" });
    expect(paged.rows).toHaveLength(40);
    expect(paged.note).toContain("Showing 1 to 40 of 44");
    expect(paged.note).toContain("Watching end dates: 41 of 44 matching watches have no end date (1 uses the 14-day default).");

    await client.close();
  });

  it("check ticket with its own watchUntil shows its own date (not the parent's) on Board, tickets find, and tickets read (BOS-4030)", async () => {
    const c = (ctx = await setup());
    const sha = "b".repeat(40);
    const live = new Date("2026-12-01T12:00:00.000Z");
    const parentEnd = new Date("2026-12-27T00:00:00.000Z");
    const checkEnd = new Date("2026-12-10T12:00:00.000Z");

    const [parent] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 6201, title: "ParentBuild", systemState: "done", mergeCommit: sha, liveAt: live, watchUntil: parentEnd }).returning();
    const [checkWithOwn] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 6202, title: "CheckOwnDate", systemState: "watching", checksTicketId: parent!.id, watchUntil: checkEnd }).returning();
    const [checkInherited] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, number: 6203, title: "CheckInheritedDate", systemState: "watching", checksTicketId: parent!.id, watchUntil: null }).returning();

    const boardCards = new Map((await c.work.board(c.project.id)).columns.flatMap((col) => col.tickets).map((t) => [t.id, t]));
    expect(boardCards.get(checkWithOwn!.id)?.watchEndsAt).toBe(checkEnd.toISOString());
    expect(boardCards.get(checkInherited!.id)?.watchEndsAt).toBe(parentEnd.toISOString());

    const client = await c.mcp();
    const find = async (args: Record<string, unknown>) => split(textOf(await client.callTool({ name: "tickets", arguments: { action: "find", ...args } })));
    const read = async (id: string) => textOf(await client.callTool({ name: "tickets", arguments: { action: "read", ticketId: id } }));

    const watching = await find({ state: "watching" });
    const byId = new Map((watching.rows as unknown as Array<Record<string, unknown> & { id: string }>).map((r) => [r.id, r]));
    expect(byId.get(checkWithOwn!.id)?.watchEndsAt).toBe(checkEnd.toISOString());
    expect(byId.get(checkWithOwn!.id)).not.toHaveProperty("watchEndDefault");
    expect(byId.get(checkInherited!.id)?.watchEndsAt).toBe(parentEnd.toISOString());
    expect(byId.get(checkInherited!.id)).not.toHaveProperty("watchEndDefault");
    expect(watching.note).toContain("Watching end dates: 0 of 2 matching watches have no end date.");

    expect(await read(checkWithOwn!.id)).toContain("Watch ends: 2026-12-10 12:00 UTC.");
    expect(await read(checkWithOwn!.id)).not.toContain("14-day default");
    expect(await read(checkInherited!.id)).toContain("Watch ends: 2026-12-27 00:00 UTC.");

    await client.close();
  });

  it("the board says when it shows only the oldest 300 open tickets", async () => {
    const c = (ctx = await setup());
    await c.db.insert(tickets).values(Array.from({ length: 302 }, (_, i) => ({ companyId: c.company.id, projectId: c.project.id, number: 1000 + i, title: `Bulk ${i}` })));
    // The board tool is only on the chat and Scrum Master servers, so call its handler directly.
    let handler: (() => Promise<unknown>) | undefined;
    registerBoard({ registerTool: ((_n: string, _c: unknown, cb: () => Promise<unknown>) => void (handler = cb)) as never }, c.db, { companyId: c.company.id, agentId: null, runId: "r" });
    const board = JSON.parse(textOf(await handler!()));
    expect(board.openTickets).toHaveLength(300);
    expect(board.openTicketsNote).toBe("showing the oldest 300 of 302 open tickets; use tickets find state=… for the rest");
  });
});
