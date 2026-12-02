// BOS-3244: a follow-up's own criteria take the same shapes as create_ticket ({text, after: "merge"} keeps its flag), and a
// before-merge one that says it needs the live host or live data is refused once, naming it; the same call again goes through.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, companies, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { liveDataCriteria, type FollowUpInput } from "../src/services/hand-offs.js";

const followUp = (patch: Partial<FollowUpInput> = {}): FollowUpInput => ({ title: "Check the export", assignee: "CEO", why: "Needs live data.", size: 2, ...patch });
const LIVE_TEXT = "The correction shows 0 stuck rows on the live server";

describe("liveDataCriteria (BOS-3244)", () => {
  it.each([
    "The correction shows 0 stuck rows on the live server",
    "Counts are right on the live",
    "Looks right against live data",
    "It works after deploy",
    "Nothing stuck after the correction runs",
    "No errors in production",
  ])("flags %s", (text) => {
    expect(liveDataCriteria([followUp({ criteria: [text] })])).toEqual([{ title: "Check the export", text }]);
  });

  it.each(["The unit tests pass", "The refusal names the criterion", "Run the tests after the parser change", "A test shows the old code fails and the new code passes"])("leaves %s alone", (text) => {
    expect(liveDataCriteria([followUp({ criteria: [text] })])).toEqual([]);
  });

  it("leaves one the existing live wording already marks after merge alone (BOS-2927)", () => {
    expect(liveDataCriteria([followUp({ criteria: ["The page loads on the server"] })])).toEqual([]);
  });

  it("leaves an after-merge criterion alone", () => {
    expect(liveDataCriteria([followUp({ criteria: [{ text: LIVE_TEXT, after: "merge" }] })])).toEqual([]);
  });
});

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
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Parent change", number: 500, systemState: "in_progress", noCode: true, ...patch }).returning())[0]!;
  return { ...built, db, close, base, co, ticket };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

async function ceo() {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId: ctx.co.ceo.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;
const close = (c: Client, ticketId: string, criteria: unknown[]) =>
  c.callTool({ name: "set_ticket_state", arguments: { ticketId, state: "done", summary: "Handed on to the check.", followUps: [{ title: "Check the export", assignee: "CEO", why: "Needs live data.", size: 2, criteria }] } });
const opened = async () => (await ctx.db.select().from(tickets).where(eq(tickets.title, "Check the export")));

describe("followUps criteria on a close (BOS-3244)", () => {
  it("refuses a before-merge live criterion once, naming it and suggesting after merge; the same call again goes through", async () => {
    const c = await ceo();
    const t = await ctx.ticket();
    const first = await close(c, t.id, [LIVE_TEXT]);
    expect(isError(first)).toBe(true);
    expect(textOf(first)).toContain(LIVE_TEXT);
    expect(textOf(first)).toContain('after: "merge"');
    expect(await opened()).toHaveLength(0);
    const second = await close(c, t.id, [LIVE_TEXT]);
    expect(isError(second)).toBe(false);
    const made = await opened();
    expect(made).toHaveLength(1);
    expect(JSON.stringify(made[0]!.acceptanceCriteria)).toContain(LIVE_TEXT);
  });

  it("a different live criterion is refused again; the refusal is kept on the closing ticket", async () => {
    const c = await ceo();
    const t = await ctx.ticket();
    expect(isError(await close(c, t.id, [LIVE_TEXT]))).toBe(true);
    expect(isError(await close(c, t.id, ["No errors in production"]))).toBe(true);
    const rows = await ctx.db.select().from(activity).where(eq(activity.ticketId, t.id));
    expect(rows.filter((r) => r.kind === "follow_up_live_criterion_refused")).toHaveLength(2);
  });

  it("takes {text, after: merge} the first time and the opened ticket keeps the flag", async () => {
    const c = await ceo();
    const t = await ctx.ticket();
    const out = await close(c, t.id, [{ text: LIVE_TEXT, after: "merge" }]);
    expect(isError(out)).toBe(false);
    const flagged = (await ctx.db.select().from(tickets)).flatMap((r) => (Array.isArray(r.acceptanceCriteria) ? (r.acceptanceCriteria as unknown[]) : [])).filter((x) => typeof x === "object" && x !== null && (x as { text?: string }).text === LIVE_TEXT);
    expect(flagged.length).toBeGreaterThan(0);
    expect(flagged.every((x) => (x as { after?: string }).after === "merge")).toBe(true);
  });

  it("a before-merge criterion with no live wording is never refused", async () => {
    const c = await ceo();
    const t = await ctx.ticket();
    expect(isError(await close(c, t.id, ["The unit tests pass"]))).toBe(false);
  });
});
