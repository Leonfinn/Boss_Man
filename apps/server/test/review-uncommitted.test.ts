// BOS-4619: uncommitted files are not on the branch. The runner's diff lists them with the merge's own rule; the move
// to review refuses them (noCode skips, Boss Man's own moves bypass, old runners and foreign files behave as before);
// and the review diff heads with a warning when files changed after the move.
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
import { uncommittedWarning } from "../src/services/review-diff-page.js";

const EMPTY: WorkspaceDiff = { baseCommit: "a".repeat(40), head: "a".repeat(40), commits: [], files: [], diff: "", truncated: false };
const REAL: WorkspaceDiff = { ...EMPTY, head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Add limiter" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/src/a.ts b/src/a.ts" };
const CLEAN: WorkspaceDiff = { ...REAL, uncommitted: { files: [] } };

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
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  const diff = { current: REAL as WorkspaceDiff, failing: false };
  built.runners.connect(reg.runnerId, (command) => {
    if (command.type === "workspace.diff")
      queueMicrotask(() => built.runners.resolveReply(diff.failing ? { requestId: command.requestId, ok: false, error: "no workspace or branch" } : { requestId: command.requestId, ok: true, data: diff.current }));
    if (command.type === "workspace.merge") queueMicrotask(() => built.runners.resolveReply({ requestId: command.requestId, ok: true, data: { status: "merged", commit: "c".repeat(40) } }));
    if (command.type === "workspace.migrations") queueMicrotask(() => built.runners.resolveReply({ requestId: command.requestId, ok: true, data: { needed: false, reason: "No other branch uses this ticket's migration numbers." } }));
    return true;
  });
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Add rate limiting", systemState: "in_progress", assigneeAgentId: dev.id, branch: "bossman/x", ...patch }).returning())[0]!;
  return { ...built, db, close, base, req, co, dev, project, diff, ticket };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

async function tokenAs(agentId: string) {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const toReview = async (id: string) => textOf(await (await tokenAs(ctx.dev.id)).callTool({ name: "set_ticket_state", arguments: { ticketId: id, state: "review", summary: "Built it." } }));
const reviewDiff = async (id: string) => textOf(await (await tokenAs(ctx.co.ceo.id)).callTool({ name: "review", arguments: { action: "diff", ticketId: id } }));

describe("move to review with uncommitted files (BOS-4619)", () => {
  it("refuses an uncommitted change to a tracked file, names it, and allows the move after committing", async () => {
    const t = await ctx.ticket();
    ctx.diff.current = { ...REAL, uncommitted: { files: ["src/a.ts"] } };
    const out = await toReview(t.id);
    expect(out).toMatch(/Not moved to review/);
    expect(out).toContain("src/a.ts");
    expect(out).toMatch(/Commit them or remove them/);
    expect((await row(t.id)).systemState).toBe("in_progress");
    ctx.diff.current = CLEAN;
    expect(await toReview(t.id)).toContain("is now review");
    expect((await row(t.id)).systemState).toBe("review");
  });

  it("refuses an untracked file that isn't ignored, names it, and allows the move after removing it", async () => {
    const t = await ctx.ticket();
    ctx.diff.current = { ...REAL, uncommitted: { files: ["notes.txt"] } };
    const out = await toReview(t.id);
    expect(out).toMatch(/Not moved to review/);
    expect(out).toContain("notes.txt");
    expect((await row(t.id)).systemState).toBe("in_progress");
    ctx.diff.current = CLEAN;
    expect(await toReview(t.id)).toContain("is now review");
  });

  it("foreign files (BOS-1231) never produce a message telling the author to commit them", async () => {
    const foreignOnly = await ctx.ticket();
    ctx.diff.current = { ...REAL, uncommitted: { files: [], foreign: ["launcher.ts"] } };
    const out = await toReview(foreignOnly.id);
    expect(out).toContain("is now review");
    expect(out).not.toMatch(/Commit them/);
    expect((await row(foreignOnly.id)).systemState).toBe("review");

    // With the author's own file beside a foreign one, only the author's file is named, and the copy is behind
    // so it is never told to commit (committing the old index would undo newer commits).
    const mixed = await ctx.ticket();
    ctx.diff.current = { ...REAL, uncommitted: { files: ["src/a.ts"], foreign: ["launcher.ts"] } };
    const refusal = await toReview(mixed.id);
    expect(refusal).toContain("src/a.ts");
    expect(refusal).not.toContain("launcher.ts");
    expect(refusal).not.toMatch(/Commit them or remove them/);
    expect(refusal).toMatch(/fallen behind its branch/);
    expect(refusal).toMatch(/Don't commit them/);
    expect(refusal).toMatch(/branch head|ask the CEO/);
    expect((await row(mixed.id)).systemState).toBe("in_progress");
  });

  it("a staged undo (or an unclear older index) is refused, names each file once and explains both ways out", async () => {
    const t = await ctx.ticket();
    ctx.diff.current = { ...REAL, uncommitted: { files: ["app.txt", "bad.txt"], foreign: ["app.txt", "bad.txt"] } };
    const out = await toReview(t.id);
    expect(out).toMatch(/Not moved to review/);
    expect(out).toContain('"app.txt"');
    expect(out).toContain('"bad.txt"');
    expect(out).not.toMatch(/Commit them or remove them/);
    expect(out).toMatch(/Don't commit them/);
    expect(out).toMatch(/staged undo/);
    expect(out).toMatch(/look before restoring/);
    expect(out).not.toMatch(/aren't this ticket's work/);
    expect(out.split('"app.txt"').length - 1).toBe(1);
    expect(out.split('"bad.txt"').length - 1).toBe(1);
    expect((await row(t.id)).systemState).toBe("in_progress");
  });

  it("an older runner that sends no list and a noCode ticket move to review as today", async () => {
    const old = await ctx.ticket();
    ctx.diff.current = REAL; // no uncommitted field
    expect(await toReview(old.id)).toContain("is now review");

    const noCode = await ctx.ticket({ noCode: true });
    ctx.diff.current = { ...REAL, uncommitted: { files: ["src/a.ts"] } };
    expect(await toReview(noCode.id)).toContain("is now review");
    expect((await row(noCode.id)).systemState).toBe("review");
  });
});

describe("review diff warning for files changed after the move (BOS-4619)", () => {
  it("names them at the top as not on the branch, and says nothing when clean or from an older runner", async () => {
    const t = await ctx.ticket({ systemState: "review" });
    ctx.diff.current = { ...REAL, uncommitted: { files: ["src/a.ts"] } };
    const out = await reviewDiff(t.id);
    const at = out.indexOf("not on the branch");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(out.startsWith("WARNING:")).toBe(true);
    expect(out).toContain("src/a.ts");
    expect(at).toBeLessThan(out.indexOf("Base "));

    ctx.diff.current = CLEAN;
    const clean = await reviewDiff(t.id);
    expect(clean).not.toContain("not on the branch");
    expect(clean).not.toContain("WARNING");

    ctx.diff.current = REAL; // older runner: no list
    const old = await reviewDiff(t.id);
    expect(old).not.toContain("not on the branch");
    expect(old).not.toContain("WARNING");
  });

  it("uncommittedWarning is empty for clean or absent, and names foreign files without asking to commit them", () => {
    expect(uncommittedWarning(undefined)).toBe("");
    expect(uncommittedWarning({ files: [] })).toBe("");
    expect(uncommittedWarning({ files: ["a.ts"] })).toContain("a.ts");
    const foreign = uncommittedWarning({ files: [], foreign: ["launcher.ts"] });
    expect(foreign).toContain("not on the branch");
    expect(foreign).toContain("launcher.ts");
    expect(foreign).not.toMatch(/Commit or remove/);
    const mixed = uncommittedWarning({ files: ["src/a.ts"], foreign: ["launcher.ts"] });
    expect(mixed).toContain("fallen behind its branch");
    expect(mixed).toMatch(/Don't commit them/);
    expect(mixed).not.toMatch(/Commit or remove them/);
    const overlap = uncommittedWarning({ files: ["app.txt", "bad.txt"], foreign: ["app.txt", "bad.txt"] });
    expect(overlap).toMatch(/staged undo/);
    expect(overlap).toMatch(/look before restoring/);
    expect(overlap).not.toMatch(/aren't this ticket's work/);
    expect(overlap.split('"app.txt"').length - 1).toBe(1);
    expect(overlap.split('"bad.txt"').length - 1).toBe(1);
  });

  it("quotes names with line breaks and caps the list in the warning and refusal", async () => {
    const tricky = uncommittedWarning({ files: ["a\nWARNING: fake", "b.ts"] });
    expect(tricky).toContain('"a\\nWARNING: fake"');
    expect(tricky).not.toContain("a\nWARNING: fake");
    const many = Array.from({ length: 12 }, (_, i) => `file-${i}.ts`);
    const capped = uncommittedWarning({ files: many });
    expect(capped).toContain('"file-9.ts"');
    expect(capped).not.toContain("file-10.ts");
    expect(capped).toContain("and 2 more");

    const t = await ctx.ticket();
    ctx.diff.current = { ...REAL, uncommitted: { files: ["a\nWARNING: fake", ...many] } };
    const out = await toReview(t.id);
    expect(out).toContain('"a\\nWARNING: fake"');
    expect(out).not.toContain("a\nWARNING: fake");
    expect(out).toContain("and 3 more");
  });
});
