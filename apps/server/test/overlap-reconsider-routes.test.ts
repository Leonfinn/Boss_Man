// BOS-4743: the other routes that set urgent or fixesLive must re-check a held ticket's same-files hold too. These
// tests go through the real HTTP/MCP routes (not updateTicket directly) so removing a hook or its wiring fails them.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { issueRunToken } from "../src/mcp.js";
import { activity, features, reviewRequests, ticketDependencies, tickets } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { inMergeLine } from "../src/services/merge-line-conflicts.js";
import { clashOnSharedFiles, fakeTrialRunner } from "./helpers/trial-runner.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await Promise.all((ctx?.clients ?? []).map((c) => c.close().catch(() => undefined)));
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const DEPLOYER = ["scripts/host-deployer.sh", "scripts/host-deployer.test.sh", "docs/09-deployer.md"];

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other" })).json() as { id: string };
  const reviewer = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Reviewer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const trial = await fakeTrialRunner(db, co.company.id, clashOnSharedFiles(db), built.runners as never);
  const clients: Client[] = [];
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: co.company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title, assigneeAgentId: dev.id, systemState: "review", ...over }).returning())[0]!;
  const approve = (id: string) => lineEvent(db, { id, companyId: co.company.id }, { event: "approved", by: "Reviewer" });
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const deps = (blocked: string) => db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked));
  const reviews = (id: string) => db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, id));
  async function holdBehind(aId: string, bId: string) {
    await approve(aId);
    await built.scheduler.onTicketReview(bId, null);
    expect((await row(bId)).systemState).toBe("review");
    expect((await row(bId)).reviewHeldAt).not.toBeNull();
    expect((await deps(bId)).map((d) => d.blockerTicketId)).toEqual([aId]);
    expect(await reviews(bId)).toEqual([]);
  }
  const releaseEvents = (id: string) => db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "overlap_priority_released")));
  return { ...built, db, close, req, mcp, co, dev, other, reviewer, project, trial, mk, holdBehind, row, deps, reviews, releaseEvents, clients };
}

describe("routes that set urgent or fixesLive re-check the hold (BOS-4743)", () => {
  it("set_ticket_state with fixesLive lifts the hold and reverses the ordinary ticket ahead", async () => {
    const c = (ctx = await setup());
    const a = await c.mk("Approved, ordinary", { diffFiles: DEPLOYER, assigneeAgentId: c.other.id });
    const b = await c.mk("Held fix", { diffFiles: DEPLOYER });
    await c.holdBehind(a.id, b.id);

    const mcp = await c.mcp(c.dev.id);
    const res = await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: b.id, state: "review", summary: "Fixed the crash; marked as a live fix.", fixesLive: "the dashboard is blank" } });
    expect(JSON.stringify(res)).not.toContain("Error");

    expect(await c.releaseEvents(b.id)).toHaveLength(1);
    expect((await c.row(b.id)).reviewHeldAt).toBeNull();
    expect((await c.deps(b.id))).toEqual([]);
    expect((await c.deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
    expect(await inMergeLine(c.db, a.id)).toMatchObject({ inLine: true });
    expect((await c.reviews(b.id)).length).toBeGreaterThan(0);
  });

  it("the owner's Priority 1 switch on a feature lifts a held ticket's hold and reverses the ordinary ticket ahead", async () => {
    const c = (ctx = await setup());
    const feature = (await c.db.insert(features).values({ companyId: c.co.company.id, title: "Big feature" }).returning())[0]!;
    const a = await c.mk("Approved, ordinary", { diffFiles: DEPLOYER, assigneeAgentId: c.other.id });
    const b = await c.mk("Held fix in the feature", { diffFiles: DEPLOYER, featureId: feature.id });
    await c.holdBehind(a.id, b.id);

    const res = await c.req("PUT", `/api/features/${feature.id}/priority-one`, { on: true });
    expect(res.statusCode).toBe(200);

    expect((await c.row(b.id)).urgent).toBe(true);
    expect(await c.releaseEvents(b.id)).toHaveLength(1);
    expect((await c.row(b.id)).reviewHeldAt).toBeNull();
    expect((await c.deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
    expect((await c.reviews(b.id)).length).toBeGreaterThan(0);
  });

  it("the review tool's fixesLive re-checks a held ticket too (when one has a review row, as an in-flight review can leave it)", async () => {
    const c = (ctx = await setup());
    const a = await c.mk("Approved, ordinary", { diffFiles: DEPLOYER, assigneeAgentId: c.other.id });
    const b = await c.mk("Held fix", { diffFiles: DEPLOYER });
    await c.holdBehind(a.id, b.id);
    // Simulate a review row left on the ticket; the submit below is refused after the hook for a missing summary.
    await c.db.insert(reviewRequests).values({ id: randomUUID(), ticketId: b.id, kind: "code", reviewerAgentId: c.reviewer.id, round: 1, seq: 1, status: "pending" });

    const mcp = await c.mcp(c.reviewer.id);
    const res = await mcp.callTool({ name: "review", arguments: { action: "submit", ticketId: b.id, verdict: "changes_requested", fixesLive: "the dashboard is blank" } });
    expect(JSON.stringify(res)).toContain("Say what needs changing");

    expect(await c.releaseEvents(b.id)).toHaveLength(1);
    expect((await c.row(b.id)).reviewHeldAt).toBeNull();
    expect((await c.deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
  });
});
