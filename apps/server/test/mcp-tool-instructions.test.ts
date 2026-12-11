// BOS-3708: no MCP tool may ship the same block of instructions twice. A duplicated 2,900-character
// block in set_ticket_state's text was the first offender; this guard fails if any tool's
// description or parameter schema repeats a block of 500 characters or more.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { issueRunToken } from "../src/mcp.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

/** The shortest exact block of `min` characters that appears at least twice in `text`, or null. */
function repeatedBlock(text: string, min = 500): string | null {
  const seen = new Set<string>();
  for (let i = 0; i + min <= text.length; i++) {
    const block = text.slice(i, i + min);
    if (seen.has(block)) return block;
    seen.add(block);
  }
  return null;
}

async function toolsFor(companyId: string, agentId: string, base: string, db: Awaited<ReturnType<typeof openPglite>>["db"]) {
  const token = await issueRunToken(db, { companyId, agentId, runId: randomUUID() });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const tools = (await client.listTools()).tools;
  await client.close();
  return tools;
}

describe("MCP tool instructions", () => {
  it("repeatedBlock finds a repeated 500-character block and leaves unique text alone", () => {
    const block = "x".repeat(500);
    expect(repeatedBlock(`${block}\n${block}`)).toBe(block);
    expect(repeatedBlock("short")).toBeNull();
    expect(repeatedBlock("a".repeat(499) + "b".repeat(499))).toBeNull();
  });

  it("never repeat a block of 500 characters or more inside one tool", async () => {
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
    ctx = { close: async () => (await built.app.close(), await close()) };
    const signed = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
    const cookie = `bm_session=${signed.cookies.find((c) => c.name === "bm_session")!.value}`;
    const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
    const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();

    const offenders: string[] = [];
    for (const [label, agentId] of [["CEO", ceo.id], ["developer", worker.id]] as const) {
      for (const tool of await toolsFor(company.id, agentId, base, db)) {
        const text = `${tool.description ?? ""}\n${JSON.stringify(tool.inputSchema ?? {})}`;
        const block = repeatedBlock(text);
        if (block) offenders.push(`${label} is offered "${tool.name}", whose instructions repeat a ${block.length}-character block: "${block.slice(0, 80)}…"`);
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  }, 60_000);
});
