// BOS-2997: a ticket parked in Backlog for a gate that has no link ("two weeks of watch data") takes a re-check date like
// Blocked does. When it passes, its assignee (or the CEO) is woken and nothing moves; and the CEO's idle-agents wake lists
// the idle agents' own parked tickets instead of saying there is nothing to do.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { IDLE_AGENTS_REASON } from "../src/services/scheduler.js";
import { waitsForNote } from "../src/services/owner-todo.js";

const DAY = 86_400_000;
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  ctx?.clients.forEach((c) => void c.close());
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
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  // A registered runner that is not connected, as idle-slots.test.ts does: it gives the company run slots to offer.
  await req("POST", `/api/companies/${company.id}/runner`);
  const clients: Client[] = [];
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const ticket = async (title: string, assigneeAgentId?: string) => (await req("POST", `/api/projects/${project.id}/tickets`, { title, ...(assigneeAgentId ? { assigneeAgentId } : {}) })).json() as { id: string };
  const wakesOf = (reason: string) => db.select().from(wakes).where(eq(wakes.reason, reason));
  return { ...built, db, close, company, ceo, worker, mcp, clients, ticket, wakesOf };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;
const GATE = "Parked in Backlog: gated on two weeks of watch data.";

describe("the wait-note check knows 'gated' (criterion 3)", () => {
  it.each(["Gated on two weeks of watch data.", "Parked in Backlog: gated until alpha closes."])("flags %j", (note) => expect(waitsForNote(note)).toBe(true));
  it.each(["Gated by the usual review.", "The gated checkout page is built."])("leaves %j", (note) => expect(waitsForNote(note)).toBe(false));
});

describe("Backlog takes a re-check date (criterion 1 and 3)", () => {
  it("stores the date and reason on a move into Backlog, and refuses the gate note with no date", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Soak the new build", c.worker.id);
    const mcp = await c.mcp(c.worker.id);
    await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "in_progress", summary: "Starting." } });

    const refused = await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "backlog", summary: GATE } });
    expect(isError(refused)).toBe(true);
    // The refusal names a date as an answer, and Backlog now takes one.
    expect(textOf(refused)).toContain("Backlog takes it too");

    const until = new Date(Date.now() + 14 * DAY).toISOString();
    const ok = await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "backlog", summary: GATE, blocked_until: until, blocked_reason: "two weeks of watch data" } });
    expect(isError(ok)).toBe(false);
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row!.blockedUntil?.toISOString()).toBe(until);
    expect(row).toMatchObject({ systemState: "backlog", blockedUntilReason: "two weeks of watch data" });
  });

  it("keeps the 30-day limit and still refuses a date with Ready", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Soak the new build", c.worker.id);
    const mcp = await c.mcp(c.worker.id);
    const far = new Date(Date.now() + 60 * DAY).toISOString();
    expect(textOf(await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "backlog", summary: "Parked.", blocked_until: far } }))).toMatch(/at most 30 days/);
    const soon = new Date(Date.now() + DAY).toISOString();
    expect(textOf(await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "ready", summary: "Go.", blocked_until: soon } }))).toContain("only go with state blocked or backlog");
  });

  it("a date left from a Blocked stay does not follow the ticket into Backlog", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Soak the new build", c.worker.id);
    await c.db.update(tickets).set({ systemState: "blocked", blockedUntil: new Date(Date.now() - DAY), blockedUntilReason: "old" }).where(eq(tickets.id, t.id));
    const mcp = await c.mcp(c.ceo.id);
    await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "backlog", summary: "Back to the pile." } });
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row).toMatchObject({ systemState: "backlog", blockedUntil: null, blockedUntilReason: null });
    await c.sweeps.run();
    expect(await c.wakesOf("backlog re-check")).toHaveLength(0);
  });
});

describe("a passed Backlog date wakes someone, once, and moves nothing (criterion 2)", () => {
  it("wakes the assignee with the reason and the note", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Soak the new build", c.worker.id);
    await c.db.update(tickets).set({ systemState: "backlog", stateNote: GATE, blockedUntil: new Date(Date.now() - 60_000), blockedUntilReason: "two weeks of watch data" }).where(eq(tickets.id, t.id));
    await c.sweeps.run();
    const woken = await c.wakesOf("backlog re-check");
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatchObject({ agentId: c.worker.id, ticketId: t.id });
    expect(woken[0]!.note).toContain("two weeks of watch data");
    expect(woken[0]!.note).toContain("gated on two weeks of watch data");
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row).toMatchObject({ systemState: "backlog", assigneeAgentId: c.worker.id, blockedUntil: null });
    // The date is spent: the next pass does not wake again.
    await c.sweeps.run();
    expect(await c.wakesOf("backlog re-check")).toHaveLength(1);
  });

  it("wakes the CEO when the ticket has no assignee, and ignores a date still ahead", async () => {
    const c = (ctx = await setup());
    const due = await c.ticket("Nobody's gate");
    const later = await c.ticket("Not yet", c.worker.id);
    await c.db.update(tickets).set({ systemState: "backlog", blockedUntil: new Date(Date.now() - 60_000) }).where(eq(tickets.id, due.id));
    await c.db.update(tickets).set({ systemState: "backlog", blockedUntil: new Date(Date.now() + DAY) }).where(eq(tickets.id, later.id));
    await c.sweeps.run();
    const woken = await c.wakesOf("backlog re-check");
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatchObject({ agentId: c.ceo.id, ticketId: due.id });
  });
});

describe("a due date is kept when nobody can be woken (BOS-3041)", () => {
  it("keeps the date and reason for an unassigned ticket while the CEO is paused, and wakes once the CEO is back", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Nobody's gate");
    const until = new Date(Date.now() - 60_000);
    await c.db.update(tickets).set({ systemState: "backlog", blockedUntil: until, blockedUntilReason: "watch data" }).where(eq(tickets.id, t.id));
    await c.db.update(agents).set({ paused: true }).where(eq(agents.id, c.ceo.id));
    await c.sweeps.run();
    expect(await c.wakesOf("backlog re-check")).toHaveLength(0);
    const [kept] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(kept!.blockedUntil?.toISOString()).toBe(until.toISOString());
    expect(kept!.blockedUntilReason).toBe("watch data");
    await c.db.update(agents).set({ paused: false }).where(eq(agents.id, c.ceo.id));
    await c.sweeps.run();
    expect(await c.wakesOf("backlog re-check")).toHaveLength(1);
  });
});

describe("a failed wake puts the date back (BOS-3041)", () => {
  it("restores the date and reason when the wake throws, and the next pass wakes the assignee once", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Soak the new build", c.worker.id);
    const until = new Date(Date.now() - 60_000);
    await c.db.update(tickets).set({ systemState: "backlog", stateNote: GATE, blockedUntil: until, blockedUntilReason: "watch data" }).where(eq(tickets.id, t.id));
    // A trigger makes the wake's own insert fail, so the wake call throws after the claim.
    await c.db.execute(sql`CREATE FUNCTION kit_fail_wake() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'wake store down'; END $$ LANGUAGE plpgsql`);
    await c.db.execute(sql`CREATE TRIGGER kit_fail_wake_t BEFORE INSERT ON wakes FOR EACH ROW WHEN (NEW.reason = 'backlog re-check') EXECUTE FUNCTION kit_fail_wake()`);
    await c.sweeps.run();
    expect(await c.wakesOf("backlog re-check")).toHaveLength(0);
    const [kept] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(kept).toMatchObject({ systemState: "backlog", blockedUntilReason: "watch data" });
    expect(kept!.blockedUntil?.toISOString()).toBe(until.toISOString());
    await c.db.execute(sql`DROP TRIGGER kit_fail_wake_t ON wakes`);
    await c.sweeps.run();
    expect(await c.wakesOf("backlog re-check")).toHaveLength(1);
    await c.sweeps.run();
    expect(await c.wakesOf("backlog re-check")).toHaveLength(1);
  });
});

describe("the idle-agents wake lists parked tickets assigned to the idle agents (criterion 4)", () => {
  it("shows an idle agent's own Backlog ticket, oldest first, with its note and date, and moves nothing", async () => {
    const c = (ctx = await setup());
    const older = await c.ticket("Old gate", c.worker.id);
    const newer = await c.ticket("Newer gate", c.worker.id);
    await c.db.update(tickets).set({ systemState: "backlog", stateNote: "Parked: waits for two weeks of watch data.", stateChangedAt: new Date(Date.now() - 20 * DAY), blockedUntil: new Date(Date.now() + 3 * DAY) }).where(eq(tickets.id, older.id));
    await c.db.update(tickets).set({ systemState: "backlog", stateNote: "Parked until alpha closes.", stateChangedAt: new Date(Date.now() - 2 * DAY) }).where(eq(tickets.id, newer.id));
    // BOS-3248: the CEO is asked only when unassigned work waits to be handed out; the parked list rides along with it.
    const unassigned = await c.ticket("Unassigned work", c.worker.id);
    await c.db.update(tickets).set({ systemState: "backlog", assigneeAgentId: null }).where(eq(tickets.id, unassigned.id));
    // Assigning the tickets queued wakes for the engineer, which would make them busy: drop them, as a settled team has none.
    await c.db.delete(wakes);
    await c.sweeps.run();
    const [ask] = await c.wakesOf(IDLE_AGENTS_REASON);
    expect(ask).toMatchObject({ agentId: c.ceo.id });
    const note = ask!.note!;
    expect(note).toContain("Parked in Backlog and assigned to these idle agents");
    expect(note).toContain("Old gate");
    expect(note).toContain("waits for two weeks of watch data");
    expect(note).toContain("no re-check date");
    expect(note.indexOf("Old gate")).toBeLessThan(note.indexOf("Newer gate"));
    for (const id of [older.id, newer.id]) expect((await c.db.select().from(tickets).where(eq(tickets.id, id)))[0]!.systemState).toBe("backlog");
  });
});
