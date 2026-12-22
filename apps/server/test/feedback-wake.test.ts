import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";

async function setup(opts: { ceoTriage?: boolean; support?: boolean } = {}) {
  const { db, close } = await openPglite();
  let clock = new Date();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 10_000 }, workspaceRoot: "/ws", now: () => clock });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  if (opts.ceoTriage) await req("PATCH", `/api/companies/${company.id}/feedback-settings`, { ceoTriage: true });
  const support = opts.support === false ? null : ((await req("POST", `/api/companies/${company.id}/agents`, { name: "Sunshine", template: "support" })).json() as { id: string });
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  const wakeRows = (agentId?: string) => db.select().from(wakes).where(agentId ? eq(wakes.agentId, agentId) : undefined);
  const noteCount = () => db.select().from(wakes).where(eq(wakes.reason, "feedback note")).then((r) => r.length);
  return { ...built, db, close: async () => (await built.app.close(), await close()), req, company, ceo, support, mcp, wakeRows, noteCount, setClock: (d: Date) => (clock = d), clock: () => clock };
}

describe("feedback note wakes (BOS-4261)", () => {
  it("queues one wake for Support naming every note, batching notes that arrive close together", async () => {
    ctx = await setup();
    const c = ctx;
    const a = (await c.req("POST", `/api/companies/${c.company.id}/feedback`, { text: "One" })).json() as { id: string };
    const b = (await c.req("POST", `/api/companies/${c.company.id}/feedback`, { text: "Two" })).json() as { id: string };
    const rows = await c.wakeRows(c.support!.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: "feedback note", ticketId: null, status: "deferred" });
    expect(rows[0]!.note).toContain(a.id);
    expect(rows[0]!.note).toContain(b.id);
    // The batch waits for the short window, not a timer or a recurring schedule.
    expect(rows[0]!.notBefore!.getTime()).toBe(c.clock().getTime() + 10_000);
    expect(await c.wakeRows(c.ceo.id)).toEqual([]);
  });

  it("never wakes Support without a new note", async () => {
    ctx = await setup();
    const c = ctx;
    await c.scheduler.tick();
    expect(await c.noteCount()).toBe(0);
    expect(await c.wakeRows(c.support!.id)).toEqual([]);
  });

  it("wakes Support for an agent-logged note with no outside source, and the note shows in Support's inbox read", async () => {
    ctx = await setup();
    const c = ctx;
    const ceo = await c.mcp(c.ceo.id);
    const logged = textOf(await ceo.callTool({ name: "feedback", arguments: { action: "log", text: "BOS-4186 review status (test note from CEO)", title: "BOS-4186 review status" } }));
    const noteId = /^Logged as note (\S+)\.$/.exec(logged)![1]!;
    await ceo.close();
    const rows = await c.wakeRows(c.support!.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toBe("feedback note");
    expect(rows[0]!.note).toContain(noteId);
    expect(await c.wakeRows(c.ceo.id)).toEqual([]);
    const support = await c.mcp(c.support!.id);
    const inbox = textOf(await support.callTool({ name: "feedback", arguments: { action: "inbox" } }));
    expect(inbox).toContain(noteId);
    expect(inbox).toContain("via agent");
    expect(inbox).toContain("BOS-4186 review status");
    await support.close();
  });

  it("falls back to the CEO when the company has no Support agent, under the CEO-triage setting", async () => {
    ctx = await setup({ support: false });
    const c = ctx;
    const off = (await c.req("POST", `/api/companies/${c.company.id}/feedback`, { text: "Off by default." })).json() as { id: string };
    expect(await c.wakeRows(c.ceo.id)).toEqual([]);
    expect(off.id).toBeTruthy();
    await c.req("PATCH", `/api/companies/${c.company.id}/feedback-settings`, { ceoTriage: true });
    const on = (await c.req("POST", `/api/companies/${c.company.id}/feedback`, { text: "After switch" })).json() as { id: string };
    const ceoWakes = await c.wakeRows(c.ceo.id);
    expect(ceoWakes).toHaveLength(1);
    expect(ceoWakes[0]).toMatchObject({ reason: "feedback" });
    expect(ceoWakes[0]!.note).toContain(on.id);
    expect(ceoWakes[0]!.note).toContain(`noteId ${on.id}`);
    expect(ceoWakes[0]!.note).toContain("with the feedback tool");
  });

  it("wakes Support for a portal note, not for a bare portal vote that arrives processed", async () => {
    ctx = await setup();
    const c = ctx;
    const idea = await c.feedback.portalIdea(c.company.id, "visitor-1", { title: "Dark mode", text: "Please add a dark theme." });
    expect(idea.what).toBe("Dark mode");
    const afterIdea = await c.wakeRows(c.support!.id);
    expect(afterIdea).toHaveLength(1);
    expect(afterIdea[0]!.note).toContain("via portal");
    const f = await c.feedback.createFeature(c.company.id, { title: "Exports", status: "planned", portalVisible: true, publicSummary: "Download your data." });
    await c.feedback.portalVote(c.company.id, "visitor-2", { featureId: f.id, importance: "important" });
    expect(await c.wakeRows(c.support!.id)).toHaveLength(1);
  });

  it("wakes Support when a portal visitor edits their comment on an existing vote", async () => {
    ctx = await setup();
    const c = ctx;
    const f = await c.feedback.createFeature(c.company.id, { title: "Exports", status: "planned", portalVisible: true, publicSummary: "Download your data." });
    await c.feedback.portalVote(c.company.id, "visitor-2", { featureId: f.id, importance: "important", comment: "First version" });
    expect(await c.wakeRows(c.support!.id)).toHaveLength(1);
    // The first wake was already handled; an edited comment updates the same note and queues a fresh wake.
    await c.db.delete(wakes).where(eq(wakes.reason, "feedback note"));
    await c.feedback.portalVote(c.company.id, "visitor-2", { featureId: f.id, importance: "important", comment: "Edited version" });
    const rows = await c.wakeRows(c.support!.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.note).toContain("via portal");
  });

  it("words the CEO fallback as paused Support when the Support agent is paused", async () => {
    ctx = await setup({ ceoTriage: true });
    const c = ctx;
    await c.db.update(agents).set({ paused: true }).where(eq(agents.id, c.support!.id));
    const note = (await c.req("POST", `/api/companies/${c.company.id}/feedback`, { text: "After pause." })).json() as { id: string };
    const ceoWakes = await c.wakeRows(c.ceo.id);
    expect(ceoWakes).toHaveLength(1);
    expect(ceoWakes[0]!.note).toContain("Support agent is paused");
    expect(ceoWakes[0]!.note).toContain(`noteId ${note.id}`);
    expect(ceoWakes[0]!.note).not.toContain("has no Support agent");
  });

  it("does not wake Support for a note Support logged itself", async () => {
    ctx = await setup();
    const c = ctx;
    const support = await c.mcp(c.support!.id);
    const logged = textOf(await support.callTool({ name: "feedback", arguments: { action: "log", text: "Customer asked for CSV export on today's call." } }));
    expect(logged).toMatch(/^Logged as note /);
    await support.close();
    expect(await c.wakeRows(c.support!.id)).toEqual([]);
  });
});
