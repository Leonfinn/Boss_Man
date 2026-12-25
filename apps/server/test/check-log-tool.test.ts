// BOS-1228: the tickets tool's check_log action opens the kept, redacted full log of a failed check job.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { eq } from "drizzle-orm";
import { activity, knownFailures, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { checkQueue } from "../src/services/check-queue.js";
import { CHECK_FAILURE_KIND } from "../src/services/check-failure-key.js";
import { logSignature } from "../src/services/known-failure-signature.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const mk = async (name: string) => {
    const co = (await req("POST", "/api/companies", { name })).json() as { company: { id: string } };
    const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: `Dev of ${name}` })).json() as { id: string };
    const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "App" })).json() as { id: string };
    return { companyId: co.company.id, devId: dev.id, projectId: project.id };
  };
  return { ...built, db, close, base, mk };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

describe("tickets check_log", () => {
  it("returns the kept log to the ticket's own company, in parts, and refuses another company", async () => {
    const a = await ctx.mk("Co A");
    const b = await ctx.mk("Co B");
    const [t] = await ctx.db.insert(tickets).values({ companyId: a.companyId, projectId: a.projectId, title: "T", number: 1, systemState: "in_progress" }).returning();
    const q = checkQueue(ctx.db);
    const { job } = await q.enqueue({ companyId: a.companyId, projectId: a.projectId, ticketId: t!.id, kind: "pre_review", scope: "quick", commit: "c1", tree: "t1" });
    await q.claimNext(null);
    // Fake secret, made up for this test.
    const log = `FAIL  related tests (exit 1)\nMY_API_KEY=hunter2fakevalue\n${"some failing output\n".repeat(4000)}LAST-LINE\n`;
    await q.complete(job.id, { runnerId: null, commit: "c1", exitCode: 1, logTail: "tail", fullLog: log });

    const open = async (company: { companyId: string; devId: string }, args: Record<string, unknown>) => {
      const token = await issueRunToken(ctx.db, { companyId: company.companyId, agentId: company.devId, runId: randomUUID() });
      const c = new Client({ name: "test", version: "0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      try {
        return await c.callTool({ name: "tickets", arguments: { action: "check_log", ticketId: t!.id, ...args } });
      } finally {
        await c.close();
      }
    };

    const first = textOf(await open(a, { jobId: job.id }));
    expect(first).toContain("FAIL  related tests (exit 1)");
    expect(first).not.toContain("hunter2fakevalue");
    expect(first).toMatch(/continue with tickets check_log offset=\d+/);
    const next = Number(/offset=(\d+)/.exec(first)![1]);
    expect(textOf(await open(a, { jobId: job.id, offset: next }))).toBeTruthy();
    // BOS-1723: no jobId lists the ticket's failed checks (2+ here) with ids and first failing line, not one log.
    const { job: job2 } = await q.enqueue({ companyId: a.companyId, projectId: a.projectId, ticketId: t!.id, kind: "merge", scope: "full", commit: "c2", tree: "t2" });
    await q.claimNext(null);
    await q.complete(job2.id, { runnerId: null, commit: "c2", exitCode: 1, logTail: " FAIL  test/b.test.ts > b > breaks\n" });
    const list = textOf(await open(a, {}));
    expect(list).toContain(`job ${job.id}: quick check`);
    expect(list).toContain(`job ${job2.id}: merge check`);
    expect(list).toContain("First failing line: test/b.test.ts > b > breaks");
    // A tail that names nothing falls back to the job's recorded reason.
    expect(list).toContain("First failing line: The check failed with exit code 1.");
    expect(list).not.toContain("some failing output");
    // Another company can't read it, even with the ids.
    const other = await open(b, { jobId: job.id });
    expect(other).toMatchObject({ isError: true });
  });
});

// BOS-3671: tickets record_failure keeps a failed check's cause and fix under its signature, read from the ticket's own failure.
describe("tickets record_failure", () => {
  const call = async (company: { companyId: string; devId: string }, args: Record<string, unknown>) => {
    const token = await issueRunToken(ctx.db, { companyId: company.companyId, agentId: company.devId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    try {
      return await c.callTool({ name: "tickets", arguments: { action: "record_failure", ...args } });
    } finally {
      await c.close();
    }
  };

  it("records by job from the job's log, by the ticket's newest failure key without one, and refuses a ticket with no failure", async () => {
    const a = await ctx.mk("Co A");
    const [t] = await ctx.db.insert(tickets).values({ companyId: a.companyId, projectId: a.projectId, title: "T", number: 1, systemState: "in_progress" }).returning();
    const q = checkQueue(ctx.db);
    const { job } = await q.enqueue({ companyId: a.companyId, projectId: a.projectId, ticketId: t!.id, kind: "pre_review", scope: "quick", commit: "c1", tree: "t1" });
    await q.claimNext(null);
    const tail = "FAIL  typecheck (exit 2)\nsrc/limit.ts(12,7): error TS2304: Cannot find name 'LIMIT'.";
    await q.complete(job.id, { runnerId: null, commit: "c1", exitCode: 2, logTail: tail, fullLog: tail });

    const byJob = textOf(await call(a, { ticketId: t!.id, jobId: job.id, cause: "The shared package was not built", fix: "Build shared first" }));
    expect(byJob).toContain("Recorded the known failure with signature: check-step:typecheck:");
    expect(byJob).toContain("Seen before: The shared package was not built. Fix: Build shared first. Found on");
    const rows = await ctx.db.select().from(knownFailures).where(eq(knownFailures.companyId, a.companyId));
    expect(rows).toEqual([expect.objectContaining({ signature: logSignature(tail), foundTicketId: t!.id, recordedByAgentId: a.devId })]);

    // A failure whose log only says that a step failed is refused, with the reason, and nothing is recorded.
    const { job: vague } = await q.enqueue({ companyId: a.companyId, projectId: a.projectId, ticketId: t!.id, kind: "merge", scope: "full", commit: "c2", tree: "t2" });
    await q.claimNext(null);
    await q.complete(vague.id, { runnerId: null, commit: "c2", exitCode: 1, logTail: "FAIL  shellcheck (exit 1)\ncheck-quick: FAILED" });
    const refused = await call(a, { ticketId: t!.id, jobId: vague.id, cause: "c", fix: "f" });
    expect(refused).toMatchObject({ isError: true });
    expect(textOf(refused)).toContain("says that a step failed but not what failed");
    expect(await ctx.db.select().from(knownFailures).where(eq(knownFailures.companyId, a.companyId))).toHaveLength(1);

    // Without a jobId: the ticket's newest failure (here a GitHub CI one at the gate); the same signature again updates it.
    const ciSig = "ci:ci / check / test > a.test.ts > waits";
    await ctx.db.insert(activity).values({ companyId: a.companyId, ticketId: t!.id, kind: CHECK_FAILURE_KIND, summary: "A check failed", detail: { key: ciSig, signature: ciSig, source: "github_ci", files: [] } });
    expect(textOf(await call(a, { ticketId: t!.id, cause: "c", fix: "f" }))).toContain("Recorded the known failure with signature: ci:ci / check / test > a.test.ts > waits");
    expect(textOf(await call(a, { ticketId: t!.id, cause: "c2", fix: "f2" }))).toContain("Updated the known failure");
    expect((await ctx.db.select().from(knownFailures).where(eq(knownFailures.companyId, a.companyId))).map((r) => r.cause).sort()).toEqual(["The shared package was not built", "c2"]);

    const [clean] = await ctx.db.insert(tickets).values({ companyId: a.companyId, projectId: a.projectId, title: "Clean", number: 2, systemState: "in_progress" }).returning();
    expect(await call(a, { ticketId: clean!.id, cause: "c", fix: "f" })).toMatchObject({ isError: true });
    expect(await call(a, { ticketId: t!.id, cause: "c" })).toMatchObject({ isError: true });
  });
});
