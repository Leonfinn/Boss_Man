// BOS-3270: every CEO run, chat or ticket, reaches one working-notes place. Files can't be it: the CEO's chat run has
// no file tools (runCapabilities), and the runner's fence grants a ticket run only its own folder, its home and its own
// temp folder, so a file saved in a no-ticket run's folder or in /tmp is refused to the next run. The place is the wiki
// page CEO_NOTES_SLUG, which the CEO template names; this test drives the real /mcp endpoint with a chat run and a
// ticket run of the same CEO and has each write, then read, what the other wrote.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CEO_NOTES_SLUG, CEO_TEMPLATE } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, runs } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { issueRunToken } from "../src/mcp.js";
import { runCapabilities } from "../src/services/run-capabilities.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, wikiBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  return { ...built, db, close, req, base, company, ceo, project };
}

type C = NonNullable<typeof ctx>;
const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content.map((x) => x.text).join("\n");

/** A live run of the CEO and its MCP client, the way the runner gets one: purpose "chat" for the owner chat, a ticket otherwise. */
async function ceoRun(c: C, kind: { chat: true } | { ticketId: string }) {
  const runId = randomUUID();
  await c.db.insert(runs).values("chat" in kind ? { id: runId, companyId: c.company.id, agentId: c.ceo.id, purpose: "chat", origin: "owner_chat" } : { id: runId, companyId: c.company.id, agentId: c.ceo.id, ticketId: kind.ticketId });
  const token = await issueRunToken(c.db, { companyId: c.company.id, agentId: c.ceo.id, runId });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://${c.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

describe("the CEO's working notes (BOS-3270)", () => {
  it("the template names the one place, and the chat run has no file tools to use instead", async () => {
    // One line in the CEO template names the page.
    expect(CEO_TEMPLATE.instructions.split("\n").filter((l) => l.includes(CEO_NOTES_SLUG))).toHaveLength(1);
    // Why it is not a file: the CEO's chat run gets board tools only (no Read/Write/Bash).
    expect(runCapabilities({ role: "ceo", duty: null }, true).boardToolsOnly).toBe(true);
    expect(runCapabilities({ role: "ceo", duty: null }, false).boardToolsOnly).toBe(false);
  });

  it("a CEO ticket run and a CEO chat run both write, then read, the same notes page", async () => {
    const c = (ctx = await setup());
    // A new company's CEO is hired with the template, so it is told where the page is from day 1.
    const [row] = await c.db.select({ instructions: agents.instructions }).from(agents).where(eq(agents.id, c.ceo.id));
    expect(row!.instructions).toContain(CEO_NOTES_SLUG);

    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Plan the week" })).json() as { id: string };
    const ticketRun = await ceoRun(c, { ticketId: t.id });
    const chatRun = await ceoRun(c, { chat: true });
    try {
      // The ticket run starts the page, as the template says: write with the slug the first time.
      const first = await ticketRun.callTool({ name: "wiki", arguments: { action: "write", slug: CEO_NOTES_SLUG, title: "Working notes", body: "# Working notes\n\n## Rules\n\n- From a ticket run: check the merge line before nudging." } });
      expect(first.isError, textOf(first)).toBeFalsy();

      // The chat run reads it, then adds its own rule.
      const readInChat = await chatRun.callTool({ name: "wiki", arguments: { action: "read", slug: CEO_NOTES_SLUG } });
      expect(readInChat.isError, textOf(readInChat)).toBeFalsy();
      expect(textOf(readInChat)).toContain("From a ticket run: check the merge line before nudging.");
      const added = await chatRun.callTool({ name: "wiki", arguments: { action: "append", slug: CEO_NOTES_SLUG, heading: "Rules", entry: "- From the owner chat: the owner wants one summary a day." } });
      expect(added.isError, textOf(added)).toBeFalsy();

      // The ticket run reads both rules back from the same page.
      const back = textOf(await ticketRun.callTool({ name: "wiki", arguments: { action: "read", slug: CEO_NOTES_SLUG } }));
      expect(back).toContain("From a ticket run: check the merge line before nudging.");
      expect(back).toContain("From the owner chat: the owner wants one summary a day.");

      // And the ticket run can add to it after the chat did.
      const more = await ticketRun.callTool({ name: "wiki", arguments: { action: "append", slug: CEO_NOTES_SLUG, heading: "Rules", entry: "- Second rule from a ticket run." } });
      expect(more.isError, textOf(more)).toBeFalsy();
      expect(textOf(await chatRun.callTool({ name: "wiki", arguments: { action: "read", slug: CEO_NOTES_SLUG } }))).toContain("Second rule from a ticket run.");
    } finally {
      await ticketRun.close();
      await chatRun.close();
    }
  });
});
