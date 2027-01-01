import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { runners, runs, tickets, wakes } from "../src/db/schema.js";
import { REVIEW_REASON } from "../src/services/scheduler.js";

/** The wrap-up request a live run on a ticket that went done gets (BOS-2309); the text is the scheduler's own. */
const finishedMessage = (sent: RunnerCommand[], runId: string) => sent.some((x) => x.type === "run.message" && x.runId === runId && x.text.includes("ticket finished") && x.interrupt === false);

/** The run.ended handling runs after the ingest commits, so a test waits for its effect rather than assuming it. */
async function waitFor(ok: () => boolean, ms = 5_000) {
  const until = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true), ["instruction-checkout"]);
  return { ...built, db, close, req, company, ceo, project, sent, runnerRow: runnerRow! };
}

describe("git workspaces on the server (R38)", () => {
  it("refuses a repo address with a credential in it", async () => {
    const c = (ctx = await setup());
    expect((await c.req("PATCH", `/api/projects/${c.project.id}`, { repoUrl: `https://bot:${"ghp_"}0123456789abcdefghijABCDEFGHIJ@github.com/a/b.git` /* joined: no key-shaped line for the secret scans (BOS-1932) */ })).statusCode).toBe(400);
    expect((await c.req("PATCH", `/api/projects/${c.project.id}`, { repoUrl: "ftp://example.com/x" })).statusCode).toBe(400);
    const ok = await c.req("PATCH", `/api/projects/${c.project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git", defaultBranch: "develop" });
    expect(ok.json()).toMatchObject({ repoUrl: "https://github.com/Leonfinn/customer-app.git", defaultBranch: "develop" });
  });

  it("launches a repo project's ticket in its worktree, records its branch, and frees it when done", async () => {
    const c = (ctx = await setup());
    await c.req("PATCH", `/api/projects/${c.project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Checkout error states", assigneeAgentId: c.ceo.id })).json();
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start")!;
    expect(start.workspace).toEqual({ projectId: c.project.id, ticketId: t.id, repoUrl: "https://github.com/Leonfinn/customer-app.git", baseRef: "main" });
    // BOS-4472: its scratch comes from the workspace, so no separate name is sent.
    expect(start.scratchId).toBeUndefined();
    expect(start.prompt).toContain("never git push");

    await c.runners.ingest(c.runnerRow, { seq: 1, at: new Date().toISOString(), event: { type: "run.workspace", runId: start.runId, ticketId: t.id, branch: `bossman/${t.id}`, baseCommit: "abc123", created: true, restoredPatch: false } });
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]).toMatchObject({ branch: `bossman/${t.id}`, baseCommit: "abc123" });

    await c.req("PATCH", `/api/tickets/${t.id}`, { state: "done" });
    // BOS-4305: the live run's working copy is kept until that run ends; its wrap-up request goes out all the same.
    expect(finishedMessage(c.sent, start.runId)).toBe(true);
    expect(c.sent).not.toContainEqual({ type: "workspace.release", projectId: c.project.id, ticketId: t.id });

    // Once the last run on the done ticket ends, the working copy is freed (its branch kept).
    await c.runners.ingest(c.runnerRow, { seq: 2, at: new Date().toISOString(), event: { type: "run.ended", runId: start.runId, stopReason: "end_turn", error: null } });
    await waitFor(() => c.sent.some((x) => x.type === "workspace.release" && x.ticketId === t.id));
  });

  it("tells a live run its ticket is finished when it goes done, but not the run that finished it (BOS-2309)", async () => {
    const c = (ctx = await setup());
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Finish while running", assigneeAgentId: c.ceo.id })).json();
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start")!;
    const finished = (runId: string) => c.sent.filter((x) => x.type === "run.message" && x.runId === runId && x.text.includes("ticket finished"));

    // The run that made the change is not told: it already knows.
    await c.scheduler.onTicketDone(t.id, start.runId);
    expect(finished(start.runId)).toEqual([]);

    // Any other live run on the ticket is, with a request only (interrupt false).
    await c.scheduler.onTicketDone(t.id);
    expect(finished(start.runId)).toEqual([expect.objectContaining({ type: "run.message", interrupt: false })]);

    // A chat run on the ticket is left alone.
    await c.db.update(runs).set({ purpose: "chat" }).where(eq(runs.id, start.runId));
    await c.scheduler.onTicketDone(t.id);
    expect(finished(start.runId)).toHaveLength(1);
  });

  it("gives a reviewer its own copy of the first ticket's work", async () => {
    const c = (ctx = await setup());
    await c.req("PATCH", `/api/projects/${c.project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Checkout error states" })).json();
    const review = async () => {
      await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: REVIEW_REASON, note: `- ${t.id} "Checkout error states": ready\n  Your code review, round 1.` });
      await c.scheduler.tick();
      return c.sent.filter((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start").at(-1)!;
    };
    // A runner that doesn't say it can make a review copy keeps today's behaviour.
    const old = await review();
    expect(old.workspace).toBeUndefined();
    expect(old.prompt).not.toContain("your own copy");
    await c.runners.ingest(c.runnerRow, { seq: 1, at: new Date().toISOString(), event: { type: "run.ended", runId: old.runId, stopReason: "end_turn", error: null } });

    c.runners.connect(c.runnerRow.id, (cmd) => (c.sent.push(cmd), true), ["review-copy", "instruction-checkout"]);
    const start = await review();
    expect(start.workspace).toEqual({ projectId: c.project.id, ticketId: t.id, repoUrl: "https://github.com/Leonfinn/customer-app.git", baseRef: "main", review: true });
    expect(start.prompt).toContain('your own copy of "Checkout error states"');
    // BOS-713: the reviewer is told, in one line, how to run a related test in the copy without installing anything.
    expect(start.prompt).toContain("packages installed from the shared store");
    expect(start.prompt).toContain("pnpm vitest run <path/to/that.test.ts>");
    // Dougal's infra review (BOS-713): the server can't tell whether the install ran, so the line says what to do when it didn't.
    expect(start.prompt).toContain('If the install didn\'t happen (node_modules is missing or the test command can\'t find vitest), run `pnpm install --frozen-lockfile --prefer-offline --store-dir "$(pnpm store path)"` in that folder first');
  });

  it("keeps the review copy when the reviewer is put on the one ticket it reviews (BOS-268)", async () => {
    const c = (ctx = await setup());
    await c.req("PATCH", `/api/projects/${c.project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Checkout error states" })).json();
    c.runners.connect(c.runnerRow.id, (cmd) => (c.sent.push(cmd), true), ["review-copy", "instruction-checkout"]);
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: REVIEW_REASON, note: `- ${t.id} "Checkout error states": ready` });
    await c.scheduler.tick();
    const start = c.sent.filter((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start").at(-1)!;
    // The run is on the ticket and still reads a copy, not the author's worktree.
    expect((await c.db.select().from(runs).where(eq(runs.id, start.runId)))[0]).toMatchObject({ ticketId: t.id });
    expect(start.workspace).toEqual({ projectId: c.project.id, ticketId: t.id, repoUrl: "https://github.com/Leonfinn/customer-app.git", baseRef: "main", review: true });
  });

  it("leaves projects without a repo in a plain directory", async () => {
    const c = (ctx = await setup());
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Write the launch post", assigneeAgentId: c.ceo.id })).json();
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start")!;
    expect(start.workspace).toBeUndefined();
    // BOS-4472: no checkout, but the ticket still gets its kept scratch (the runner reads this name).
    expect(start.scratchId).toBe(t.id);
    expect(start.cwd).toMatch(/^\/ws\//);
    expect(start.prompt).not.toContain("git push");
  });
});
