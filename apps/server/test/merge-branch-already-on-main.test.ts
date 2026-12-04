// BOS-3481: a reopened ticket's fix was committed on a side branch while the ticket's own branch was already inside main.
// The gate "merged" the branch, found nothing new, and recorded main's head (another ticket's commit) as the merge, so the
// ticket closed with none of its code landed. Now the gate sends it back with a clear line, and the move to review refuses
// while the copy holds commits the ticket's branch lacks.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { landingText } from "../src/services/review-common.js";
import { approveAndWait } from "./helpers.js";

const MAIN_HEAD = "9".repeat(40);
const SIDE_HEAD = "b".repeat(40);
const STRAY = "the copy is on branch bossman/x-fix2, not the ticket's branch bossman/x, and only bossman/x is brought over (to fix: git branch -f bossman/x HEAD && git switch bossman/x)";
// The copy's HEAD holds the fix on a side branch: commits and files show, but the runner's shared repo lacks the commit.
const SIDE: WorkspaceDiff = { baseCommit: "a".repeat(40), head: SIDE_HEAD, commits: [{ sha: SIDE_HEAD, subject: "Fix" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/src/a.ts b/src/a.ts", truncated: false, unsynced: `commit ${SIDE_HEAD.slice(0, 12)} isn't in the runner's shared repo: ${STRAY}` };
const ON_BRANCH: WorkspaceDiff = { ...SIDE, unsynced: undefined };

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
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  const state = { diff: SIDE as WorkspaceDiff, merge: { status: "already_merged", commit: MAIN_HEAD } as object };
  built.runners.connect(reg.runnerId, (c) => {
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") reply(state.diff);
    if (c.type === "workspace.merge") reply(state.merge);
    if (c.type === "workspace.carried") reply({ carried: [] });
    if (c.type === "workspace.migrations") reply({ needed: false, reason: "none" });
    return true;
  }, ["carried-check"]);
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Fix the thing", systemState: "in_progress", assigneeAgentId: dev.id, branch: "bossman/x", ...patch }).returning())[0]!;
  return { ...built, db, close, base, req, co, dev, state, ticket };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
async function toReview(id: string) {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId: ctx.dev.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return textOf(await c.callTool({ name: "set_ticket_state", arguments: { ticketId: id, state: "review", summary: "Fixed it." } }));
}

describe("a merge whose branch is already inside main (BOS-3481)", () => {
  it("is sent back with a clear line, not recorded as merged with main's head", async () => {
    const t = await ctx.ticket({ systemState: "review" });
    const verdict = (await approveAndWait(ctx.req, t.id)).json() as { verdict: string; outcome: string; message: string };
    expect(verdict).toMatchObject({ verdict: "approved", outcome: "empty" });
    expect(verdict.message).toContain("has no commits beyond");
    expect(verdict.message).toContain("nothing to merge");
    const after = await row(t.id);
    expect(after.systemState).toBe("in_progress");
    expect(after.mergeCommit).toBeNull();
    expect(after.mergedAt).toBeNull();
    const logged = (await ctx.db.select().from(activity).where(eq(activity.ticketId, t.id))).map((a) => a.summary);
    expect(logged.some((s) => s.includes("has no commits beyond") && s.includes("Nothing was recorded as merged"))).toBe(true);
    // The runner's own reason is passed on in the activity detail, and the author's message says how to move the work.
    const rows = await ctx.db.select().from(activity).where(eq(activity.ticketId, t.id));
    expect(rows.some((a) => JSON.stringify(a.detail ?? {}).includes("git branch -f bossman/x HEAD"))).toBe(true);
    expect(verdict.message).toContain("git branch -f");
  });

  it("the landing line says so instead of 'nothing in the repository changed'", () => {
    const note = "Not merged: the ticket's branch bossman/x has no commits beyond main: nothing to merge.";
    const text = landingText({ outcome: "empty", detail: { status: "already_merged", note } }, { branch: "main", assignee: "Dev" });
    expect(text).toContain("has no commits beyond main");
    expect(text).not.toContain("nothing in the repository changed");
    expect(landingText({ outcome: "empty" }, { branch: "main", assignee: "Dev" })).toContain("nothing in the repository changed");
  });
});

describe("a move to review while the copy holds commits the ticket's branch lacks (BOS-3481)", () => {
  it("is refused with the runner's reason and the fix", async () => {
    const t = await ctx.ticket();
    const out = await toReview(t.id);
    expect(out).toContain("holds commits the ticket's branch doesn't have");
    expect(out).toContain("git branch -f bossman/x HEAD");
    expect((await row(t.id)).systemState).toBe("in_progress");
  });

  it("goes through once the work is on the ticket's branch", async () => {
    ctx.state.diff = ON_BRANCH;
    const t = await ctx.ticket();
    expect(await toReview(t.id)).toContain("is now review");
  });
});
