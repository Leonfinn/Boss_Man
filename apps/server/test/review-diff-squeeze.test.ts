// BOS-3954: the quick check's squeeze step never changes a check's exit code, so a FAILED line on a changed test used to reach
// nobody. The reviewer's `review diff` now shows it for the passed pre-review check of the exact head being reviewed, as a
// must-fix, together with the three test shapes to check; a finding for another commit is not shown, and neither are the
// "no answer" and "could not run" lines.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { squeezeFailures, type WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkJobs, companies, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { TEST_SHAPES_REVIEW_LINE } from "../src/services/hand-offs.js";

const HEAD = "b".repeat(40);
const DIFF: WorkspaceDiff = { baseCommit: "a".repeat(40), head: HEAD, commits: [], files: [{ path: "apps/web/test/slow.test.tsx", added: 1, removed: 0 }], diff: "diff", truncated: false };
const FOUND = [
  "SQUEEZE  pass: apps/server/test/ok.test.ts",
  "SQUEEZE  FAILED on a slow, busy CPU (a must-fix before approval; at the merge gate it is report only): apps/web/test/slow.test.tsx",
  "      AssertionError: too slow",
  "check-quick: all steps passed",
].join("\n");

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
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  built.runners.connect(reg.runnerId, (command) => {
    if (command.type === "workspace.diff") queueMicrotask(() => built.runners.resolveReply({ requestId: (command as { requestId: string }).requestId, ok: true, data: DIFF }));
    return true;
  });
  const [ticket] = await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Test-only change", number: 700, systemState: "review", branch: "bossman/x" }).returning();
  return { ...built, db, close, base, co, project: project.id, ticket: ticket! };
}

async function job(commit: string, state: "passed" | "failed", logTail: string) {
  await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project, ticketId: ctx.ticket.id, kind: "pre_review", scope: "quick", commit, tree: `tree-${Math.random()}`, state, logTail, endedAt: new Date() } as never);
}

async function reviewDiff(): Promise<string> {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId: ctx.co.ceo.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  const r = await c.callTool({ name: "review", arguments: { action: "diff", ticketId: ctx.ticket.id } });
  return (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

describe("review diff shows a passed check's squeeze finding (BOS-3954)", () => {
  it("names the FAILED files of the head's passed pre-review check as a must-fix, and the test shapes to check", async () => {
    expect(squeezeFailures(FOUND)).toEqual(["apps/web/test/slow.test.tsx"]);
    await job(HEAD, "passed", FOUND);
    const out = await reviewDiff();
    expect(out).toContain("SQUEEZE FAILED, a must-fix before you approve");
    expect(out).toContain("they failed: apps/web/test/slow.test.tsx. They pass at the gate and fail on GitHub's 2.5 to 5 times slower machines.");
    expect(out).toContain("Request changes until each is fixed");
    expect(out).toContain(TEST_SHAPES_REVIEW_LINE);
    expect(out).toContain(`apps/web/test/slow.test.tsx (+1 -0)`);
    // The finding heads the patch, so a reviewer paging the diff meets it before the code (the patch itself ends the reply).
    const patchAt = out.lastIndexOf(`\n${DIFF.diff}`);
    expect(patchAt).toBeGreaterThan(0);
    expect(out.indexOf("SQUEEZE FAILED, a must-fix")).toBeLessThan(patchAt);
  });

  it("shows nothing for a clean pass, for a no-answer line, or for a finding on a commit that is not the head", async () => {
    await job(HEAD, "passed", "SQUEEZE  no answer (stopped before it finished; neither pass nor fail): apps/web/test/slow.test.tsx\ncheck-quick: all steps passed");
    expect(await reviewDiff()).not.toContain("SQUEEZE FAILED, a must-fix");
    await job("c".repeat(40), "passed", FOUND);
    let out = await reviewDiff();
    expect(out).not.toContain("SQUEEZE FAILED, a must-fix");
    expect(out).toContain(TEST_SHAPES_REVIEW_LINE);
    // A failed job of the head is the author's bounce, not a finding for the reviewer.
    await job(HEAD, "failed", FOUND);
    out = await reviewDiff();
    expect(out).not.toContain("SQUEEZE FAILED, a must-fix");
  });
});
