// BOS-2986: when the runner couldn't measure a ticket's diff from main (BOS-2984's staleBase), the reviewer's
// `review diff` says so at the top and doesn't call the file list the branch's own changes (BOS-2956: a one-file
// branch showed 120 of main's files).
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
import { diffFilesHeading, staleBaseWarning } from "../src/services/review-diff-page.js";

const REASON = "fetching origin failed: timed out";
const DIFF: WorkspaceDiff = { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [], files: [{ path: "apps/updater/test/x.test.ts", added: 1, removed: 0 }], diff: "diff", truncated: false };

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
  const [ticket] = await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Test-only change", number: 500, systemState: "review", branch: "bossman/x" }).returning();
  return { ...built, db, close, base, co, ticket: ticket! };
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

async function reviewDiff(): Promise<string> {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId: ctx.co.ceo.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  const r = await c.callTool({ name: "review", arguments: { action: "diff", ticketId: ctx.ticket.id } });
  return (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
}

describe("review diff with a stale base (BOS-2986)", () => {
  it("opens with the runner's reason and doesn't call the list the branch's files", async () => {
    answer = { ...DIFF, staleBase: REASON };
    const out = await reviewDiff();
    expect(out.startsWith("WARNING: this diff could not be measured from the main branch")).toBe(true);
    expect(out).toContain(`(${REASON})`);
    expect(out).toContain("(the ticket's recorded start, not the merge-base with main)");
    expect(out).toContain(`may include main's changes, not only this branch's):\napps/updater/test/x.test.ts (+1 -0)`);
    expect(out).not.toMatch(/^Files:$/m);
  });

  it("a diff measured from main reads as before", async () => {
    const out = await reviewDiff();
    expect(out).not.toContain("WARNING");
    expect(out).not.toContain("recorded start");
    expect(out).toContain("Files:\napps/updater/test/x.test.ts (+1 -0)");
  });
});

describe("staleBaseWarning / diffFilesHeading", () => {
  it("are empty and plain when the base is good", () => {
    expect(staleBaseWarning(undefined)).toBe("");
    expect(staleBaseWarning("")).toBe("");
    expect(diffFilesHeading(undefined)).toBe("Files:");
  });
  it("name the reason when it isn't", () => {
    expect(staleBaseWarning(REASON)).toContain(REASON);
    expect(diffFilesHeading(REASON)).not.toBe("Files:");
  });
});
