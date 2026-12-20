// BOS-3695: the settled-facts lint runs on ticket text too, not only owner cards and plan summaries. The promo video is
// silent (owner ruling), so create_ticket (title and body), update_ticket (title and body) and ticket_reply refuse a
// banned shape such as "promo video with sound", quoting the owner's ruling, and let through a line that says it is silent
// or talks about sound in another sense. On today's code (before this change) the same calls go through, which is the
// proof the guard is what refuses them.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { issueRunToken } from "../src/mcp.js";

let server: Awaited<ReturnType<typeof boot>>;

async function boot() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: `Settled Co ${randomUUID().slice(0, 6)}` })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const token = await issueRunToken(db, { companyId: co.company.id, agentId: co.ceo.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    return { error: !!r.isError, text: r.content[0]?.text ?? "" };
  };
  const create = (args: Record<string, unknown>) => call("create_ticket", { size: 2, risk: "low", ...args });
  const made = async (title: string) => (await call("create_ticket", { title, size: 2, risk: "low", assignee: "CEO" })).text.match(/Created ticket ([0-9a-f-]{36})/)?.[1] ?? null;
  return { db, co, project, call, create, made, close, app: built.app, client: c };
}

beforeAll(async () => { server = await boot(); }, 120_000);
afterAll(async () => { await server.client.close(); await server.app.close(); await server.close(); });

const BANNED = "Add the promo video with sound to the landing page";
const OWNER_WORDS = 'The owner settled this on 2026-12-05: "there is no sound to the video?"';

describe("the settled-facts lint on ticket text (BOS-3695)", () => {
  it("create_ticket refuses a banned title, naming the fact and the owner's words", async () => {
    const r = await server.create({ title: BANNED, body: "A clip for the home page." });
    expect(r.error).toBe(true);
    expect(r.text).toContain("settled fact promo-video-silent");
    expect(r.text).toContain(OWNER_WORDS);
    expect(r.text).toContain("mediaFacts");
  });

  it("create_ticket refuses a banned phrase in the body too", async () => {
    const r = await server.create({ title: "Landing page media", body: "The new tour with audio goes near the top." });
    expect(r.error).toBe(true);
    expect(r.text).toContain("settled fact promo-video-silent");
  });

  it("create_ticket lets through a line that says the video is silent, and sound in another sense", async () => {
    expect((await server.create({ title: "Show the silent promo video on the home page", body: "It has no sound and no music; captions only." })).error).toBe(false);
    // "sound" as in sound design for the app, not the video's audio: no video word within the banned distance.
    expect((await server.create({ title: "Add a button click sound to the board", body: "A short sound when a card moves." })).error).toBe(false);
  });

  it("update_ticket refuses a banned title and body, and lets a silent wording through", async () => {
    const id = await server.made("Landing page media placeholder");
    expect(id).toBeTruthy();
    const badTitle = await server.call("update_ticket", { ticketId: id, title: "Rename: the promo video with sound", reason: "Clearer title" });
    expect(badTitle.error).toBe(true);
    expect(badTitle.text).toContain("settled fact promo-video-silent");
    const badBody = await server.call("update_ticket", { ticketId: id, body: "Add the full video with music under the hero.", reason: "Scope" });
    expect(badBody.error).toBe(true);
    expect(badBody.text).toContain(OWNER_WORDS);
    const ok = await server.call("update_ticket", { ticketId: id, title: "Rename: the silent promo video on the home page", reason: "Say what it is" });
    expect(ok.error).toBe(false);
  });

  it("ticket_reply refuses a banned reply, naming the fact, and lets a silent wording through", async () => {
    const id = await server.made("Landing page media for a reply");
    expect(id).toBeTruthy();
    const bad = await server.call("ticket_reply", { ticketId: id, text: "Done: the promo video with sound is on the page now.", notAnAsk: true });
    expect(bad.error).toBe(true);
    expect(bad.text).toContain("settled fact promo-video-silent");
    expect(bad.text).toContain(OWNER_WORDS);
    const ok = await server.call("ticket_reply", { ticketId: id, text: "Done: the silent promo video is on the page now; it has no sound.", notAnAsk: true });
    expect(ok.error).toBe(false);
  });
});
