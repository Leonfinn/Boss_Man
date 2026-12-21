// BOS-4172: a follow-up written on a state move goes through the same similar-title check create_ticket makes.
// When an open ticket in the same project has a similar title, the follow-up is not opened and the move's result
// names that ticket; notDuplicateReason on the entry opens it anyway (kept on the new ticket). An unrelated title
// is opened as today, and an existing open follow-up ticket is left untouched.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

let server: Awaited<ReturnType<typeof boot>>;
let ctx: Awaited<ReturnType<typeof setup>>;

async function boot() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  return { built, db, close, base, cookie, companies: 0 };
}

async function setup() {
  const { built, db, base, cookie } = server;
  const clients: Client[] = [];
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: `Follow-up Dup Co ${++server.companies}` })).json() as { company: { id: string }; ceo: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const ticket = async (patch: Record<string, unknown> = {}) =>
    (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Backfill features", systemState: "in_progress", noCode: true, assigneeAgentId: dev.id, ...patch }).returning())[0]!;
  const agent = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: co.company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const mine = async () => (await db.select().from(tickets)).filter((x) => x.projectId === project.id);
  return { db, req, co, dev, project, ticket, agent, mine, done: async () => { await Promise.all(clients.map((c) => c.close())); } };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

beforeAll(async () => { server = await boot(); }, 120_000);
afterAll(async () => { await server.built.app.close(); await server.close(); });
beforeEach(async () => { ctx = await setup(); });
afterEach(async () => { await ctx.done(); });

describe("BOS-4172: follow-ups go through the similar-title check", () => {
  it("does not open a follow-up whose title is similar to an open ticket in the project; the result names it", async () => {
    const open = await ctx.ticket({ title: "Republish the website from main once the 10 December What's new has merged", systemState: "ready" });
    const t = await ctx.ticket({ title: "Release log: record 5eac0c87" });
    const before = (await ctx.mine()).length;
    const c = await ctx.agent(ctx.dev.id);
    const r = await c.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "done", summary: "Logged. Handing the republish on.", followUps: [{ title: "Republish the website from the commit that carries the 10 December What's new entry", assignee: "CEO", why: "The release log says the section is not on main.", size: 2, criteria: ["The site shows the 10 December section"], notDuplicateReason: undefined }] } });
    // The similar-title guard is notDuplicateReason-gated, so this entry (with the reason unset) is refused.
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    const after = await ctx.mine();
    expect(after.length).toBe(before);
    expect(textOf(r)).toContain("was not opened");
    expect(textOf(r)).toContain(open.id);
    expect(after.some((x) => x.title === "Republish the website from the commit that carries the 10 December What's new entry")).toBe(false);
  });

  it("a not-duplicate reason and an unrelated title are both opened as today", async () => {
    const open = await ctx.ticket({ title: "Republish the website from main once the 10 December What's new has merged", systemState: "ready" });
    const t = await ctx.ticket({ title: "Release log: record 5eac0c87" });
    const c = await ctx.agent(ctx.dev.id);
    // With a reason, the similar-title follow-up goes through and the reason is kept on the new ticket.
    const withReason = await c.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "done", summary: "Logged. Handing the republish on.", followUps: [{ title: "Republish the website from the commit that carries the 10 December What's new entry", assignee: "CEO", why: "Different release than the open one.", size: 2, criteria: ["The site shows the 10 December section"], notDuplicateReason: "This is the October release, not the open 10 December one" }] } });
    expect((withReason as { isError?: boolean }).isError).toBeFalsy();
    expect(textOf(withReason)).toContain("opened the follow-up");
    const similarMade = (await ctx.mine()).find((x) => x.title === "Republish the website from the commit that carries the 10 December What's new entry");
    expect(similarMade).toBeTruthy();
    expect(similarMade!.body).toContain("This is the October release, not the open 10 December one");
    // An unrelated title opens as today.
    const t2 = await ctx.ticket({ title: "Backfill another feature" });
    const unrelated = await c.callTool({ name: "set_ticket_state", arguments: { ticketId: t2.id, state: "done", summary: "Done. Handing the infra check on.", followUps: [{ title: "Check the CI runners are swapping cleanly", assignee: "CEO", why: "Needs a look.", size: 1, criteria: ["Runners swap cleanly"] }] } });
    expect((unrelated as { isError?: boolean }).isError).toBeFalsy();
    expect((await ctx.mine()).some((x) => x.title === "Check the CI runners are swapping cleanly")).toBe(true);
    // The open ticket the first attempt was checked against is unchanged.
    const openAfter = (await ctx.db.select().from(tickets).where(eq(tickets.id, open.id)))[0]!;
    expect(openAfter.title).toBe("Republish the website from main once the 10 December What's new has merged");
    expect(openAfter.systemState).toBe("ready");
  });

  it("leaves an existing open follow-up ticket unchanged when a later similar follow-up is refused", async () => {
    const existing = await ctx.ticket({ title: "Republish the website from main once the 10 December What's new has merged", systemState: "ready" });
    const before = (await ctx.db.select().from(tickets).where(eq(tickets.id, existing.id)))[0]!;
    const t = await ctx.ticket({ title: "Release log: record 5eac0c87" });
    const c = await ctx.agent(ctx.dev.id);
    const r = await c.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "done", summary: "Logged. Handing the republish on.", followUps: [{ title: "Republish the website from the commit that carries the 10 December What's new entry", assignee: "CEO", why: "Same job as the open one.", size: 2, criteria: ["The site shows the 10 December section"] }] } });
    expect(textOf(r)).toContain("was not opened");
    const after = (await ctx.db.select().from(tickets).where(eq(tickets.id, existing.id)))[0]!;
    expect(after.title).toBe(before.title);
    expect(after.systemState).toBe(before.systemState);
    expect(after.stateNote).toBe(before.stateNote);
    expect(after.body).toBe(before.body);
    expect(after.assigneeAgentId).toBe(before.assigneeAgentId);
  });
});
