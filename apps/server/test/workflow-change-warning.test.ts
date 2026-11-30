// BOS-3123: a branch that changes .github/workflows says, in the ticket read, the reviewer's diff and the
// Ticket page's record, that its new CI steps have not run on GitHub yet (the check before review uses main's workflows).
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

const file = (path: string) => ({ path, added: 1, removed: 0 });
const DIFF: WorkspaceDiff = { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [], files: [file("apps/web/src/x.tsx")], diff: "diff", truncated: false };
const WORKFLOW_DIFF: WorkspaceDiff = { ...DIFF, files: [file("apps/web/src/x.tsx"), file(".github/workflows/ci.yml")] };
const LINE = "its new or changed CI steps have not run on GitHub yet";

let ctx: Awaited<ReturnType<typeof setup>>;
let answer: WorkspaceDiff = DIFF;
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
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  built.runners.connect(reg.runnerId, (command) => {
    const ok = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (command as { requestId: string }).requestId, ok: true, data }));
    if (command.type === "workspace.diff") ok(answer);
    return true;
  });
  const [ticket] = await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Change CI", number: 500, systemState: "review", branch: "bossman/x" }).returning();
  return { ...built, db, close, base, co, req, ticket: ticket! };
}

beforeEach(async () => {
  answer = DIFF;
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

async function tool(name: string, args: Record<string, unknown>): Promise<string> {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId: ctx.co.ceo.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  const r = await c.callTool({ name, arguments: { ticketId: ctx.ticket.id, ...args } });
  return (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
}

describe("workflow change warning (BOS-3123)", () => {
  it("shows in the ticket read, the reviewer's diff and the record when the branch changes a workflow", async () => {
    answer = WORKFLOW_DIFF;
    const read = await tool("tickets", { action: "read" });
    expect(read).toContain(".github/workflows/ci.yml");
    expect(read).toContain(LINE);
    expect(read).toContain("joined with main to merge");
    const diff = await tool("review", { action: "diff" });
    expect(diff).toContain(`WARNING: This branch changes .github/workflows/ci.yml: ${LINE}`);
    const rec = (await ctx.req("GET", `/api/tickets/${ctx.ticket.id}/record`)).json() as { workflowWarning: string | null; filesChanged: number };
    expect(rec.workflowWarning).toContain(LINE);
    expect(rec.filesChanged).toBe(2);
  });

  it("shows nothing on a branch that leaves .github/workflows alone", async () => {
    expect(await tool("tickets", { action: "read" })).not.toContain(LINE);
    expect(await tool("review", { action: "diff" })).not.toContain(LINE);
    expect(((await ctx.req("GET", `/api/tickets/${ctx.ticket.id}/record`)).json() as { workflowWarning: string | null }).workflowWarning).toBeNull();
  });
});
