// BOS-3261: the ordinary review follows the company's purpose (its name and what it asks), a ticket in a project with no
// repo needs an approved review before it closes when the company's toggle says so, and a company with no purpose keeps
// all three behaviours it had before.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { reviewRequests, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { purposeToggleOn } from "../src/services/purpose.js";
import { approvedReview, requestReviews, wakeReviewers } from "../src/services/review-kinds.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const clients: Client[] = [];
  ctx = { close: async () => (await Promise.all(clients.map((c) => c.close().catch(() => undefined))), await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "Review Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Writer" })).json();
  // No repoUrl: a project with no repo.
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Handbook" })).json();
  const ticket = async () => (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Page ${randomUUID().slice(0, 4)}`, assigneeAgentId: worker.id })).json() as { id: string };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const done = async (c: Client, ticketId: string) => textOf(await c.callTool({ name: "set_ticket_state", arguments: { ticketId, state: "done", summary: "Written and filed." } }));
  const pick = (purpose: string) => req("PATCH", `/api/companies/${company.id}`, { purpose });
  return { ...built, db, req, company, worker, ticket, row, mcp, done, pick };
}

describe("review before a no-repo ticket closes (BOS-3261)", () => {
  it("a company with no purpose closes a no-repo ticket as it always did", async () => {
    const c = await setup();
    const t = await c.ticket();
    expect(await purposeToggleOn(c.db, c.company.id, "documentsCloseWithoutRepo")).toBe(false);
    expect(await c.done(await c.mcp(c.worker.id), t.id)).not.toContain("needs a review");
    expect((await c.row(t.id)).systemState).toBe("done");
  });

  it("Documents refuses done until the review is approved, then allows it", async () => {
    const c = await setup();
    expect((await c.pick("documents")).statusCode).toBe(200);
    expect(await purposeToggleOn(c.db, c.company.id, "documentsCloseWithoutRepo")).toBe(true);
    const t = await c.ticket();
    const worker = await c.mcp(c.worker.id);
    const refused = await c.done(worker, t.id);
    expect(refused).toContain("needs a review");
    expect(refused).toContain('move the ticket to "review"');
    expect((await c.row(t.id)).systemState).not.toBe("done");
    // A pending review is not a pass.
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", round: 1, status: "pending" });
    expect(await approvedReview(c.db, t.id)).toBe(false);
    expect(await c.done(worker, t.id)).toContain("needs a review");
    await c.db.update(reviewRequests).set({ status: "approved" }).where(eq(reviewRequests.ticketId, t.id));
    expect(await approvedReview(c.db, t.id)).toBe(true);
    expect(await c.done(worker, t.id)).not.toContain("needs a review");
    expect((await c.row(t.id)).systemState).toBe("done");
  });

  it("the owner can switch the toggle off on its own, and a cancelled ticket never needs a review", async () => {
    const c = await setup();
    await c.pick("homelab");
    const t = await c.ticket();
    const worker = await c.mcp(c.worker.id);
    const cancelled = textOf(await worker.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "done", outcome: "cancelled", summary: "Not needed any more." } }));
    expect(cancelled).not.toContain("needs a review");
    await c.req("PATCH", `/api/companies/${c.company.id}`, { purposeToggles: { documentsCloseWithoutRepo: false } });
    expect(await purposeToggleOn(c.db, c.company.id, "documentsCloseWithoutRepo")).toBe(false);
  });
});

describe("the review's name follows the purpose (BOS-3261)", () => {
  const wakeText = async (c: Awaited<ReturnType<typeof setup>>) => {
    const t = await c.ticket();
    const full = await c.row(t.id);
    const rows = await requestReviews(c.db, full);
    const notes: string[] = [];
    await wakeReviewers(c.db, full, rows, async (_agent, input) => void notes.push(input.note));
    return notes.join("\n");
  };

  it("no purpose keeps 'code review' and its focus line", async () => {
    const c = await setup();
    const text = await wakeText(c);
    expect(text).toContain("Your code review, round 1: look at correctness, edge cases, tests and fit with the existing design.");
  });

  it("Documents asks the document questions, and tests are not among them", async () => {
    const c = await setup();
    await c.pick("documents");
    const text = await wakeText(c);
    expect(text).toContain("Your document review, round 1: look at whether the facts are checked, the brief is met and the words are plain.");
    expect(text).not.toContain("tests");
  });

  it("Homelab is an operations change review", async () => {
    const h = await setup();
    await h.pick("homelab");
    expect(await wakeText(h)).toContain("Your operations change review, round 1: look at whether the rollback is named");
  });

  it("Media is a media review", async () => {
    const m = await setup();
    await m.pick("media");
    expect(await wakeText(m)).toContain("Your media review, round 1: look at whether the brief is met, the rights and sources are right");
  });
});
