// BOS-3150: the sweeps' branch head is read with workspace.head (one rev-parse on the runner) from a runner that announces
// "branch-head", not with a fetch and a full workspace.diff per ticket; an older runner without it is asked for the diff as before.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkJobs, projects, reviewRequests, tickets } from "../src/db/schema.js";
import { eq } from "drizzle-orm";

const sha = (c: string) => c.repeat(40);
let ctx: { app: { close: () => Promise<unknown> }; close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(features: string[]) {
  const { db, close } = await openPglite();
  const fetch = (async (input: string | URL | Request) => {
    throw new Error(`unexpected outside call: ${String(input)}`);
  }) as typeof globalThis.fetch;
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch, now: () => new Date() });
  ctx = { app: built.app, close };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const reg = (await req("POST", `/api/companies/${companyId}/runner`)).json() as { runnerId: string };
  const [project] = await db.insert(projects).values({ companyId, name: "App", repoUrl: "https://example.com/app.git" }).returning();
  const [ticket] = await db.insert(tickets).values({ companyId, projectId: project!.id, title: "Build the thing" }).returning();
  const asked: RunnerCommand["type"][] = [];
  built.runners.connect(
    reg.runnerId,
    (c) => {
      const requestId = (c as { requestId?: string }).requestId;
      if (!requestId) return true;
      asked.push(c.type);
      const ok = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId, ok: true, data }));
      if (c.type === "workspace.head") ok({ head: sha("e") });
      else if (c.type === "workspace.diff") ok({ baseCommit: sha("a"), head: sha("d"), tree: sha("f"), commits: [], files: [], diff: "", truncated: false });
      else queueMicrotask(() => built.runners.resolveReply({ requestId, ok: false, error: `no reply for ${c.type}` }));
      return true;
    },
    features,
  );
  return { review: built.review, sweeps: built.sweeps, db, req, ticketId: ticket!.id, asked };
}

describe("the branch head for sweeps (BOS-3150)", () => {
  it("asks a runner with branch-head for the head alone, never for the diff", async () => {
    const s = await setup(["branch-head"]);
    expect(await s.review.head(s.ticketId)).toBe(sha("e"));
    expect(s.asked).toEqual(["workspace.head"]);
  });

  it("the sweep's check hold step reads the head with workspace.head, not workspace.diff, and moves the waiting ticket in", async () => {
    const s = await setup(["branch-head"]);
    const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticketId));
    const dev = (await s.req("POST", `/api/companies/${t!.companyId}/agents`, { name: "Engineer" })).json() as { id: string };
    await s.db.update(tickets).set({ systemState: "in_progress", assigneeAgentId: dev.id, acceptanceCriteria: ["Works"], stateNote: "Done. 1 pass" } as never).where(eq(tickets.id, s.ticketId));
    await s.db.insert(checkJobs).values({ companyId: t!.companyId, projectId: t!.projectId, ticketId: s.ticketId, kind: "pre_review", scope: "quick", commit: sha("e"), tree: sha("f"), state: "running", requestedBy: dev.id });
    const pass = await s.sweeps.run();
    expect(pass.failedSteps ?? []).not.toContain("check hold");
    expect(s.asked).toContain("workspace.head");
    expect(s.asked).not.toContain("workspace.diff");
    const [after] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticketId));
    expect(after!.systemState).toBe("review");
    expect(after!.checkHoldAt).not.toBeNull();
  });

  it("asks an older runner for the diff and reads its head", async () => {
    const s = await setup([]);
    expect(await s.review.head(s.ticketId)).toBe(sha("d"));
    expect(s.asked).toEqual(["workspace.diff"]);
  });

  it("review.submit reads the head with workspace.head on a runner with branch-head (BOS-4503)", async () => {
    const s = await setup(["branch-head"]);
    const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticketId));
    const dev = (await s.req("POST", `/api/companies/${t!.companyId}/agents`, { name: "Engineer" })).json() as { id: string };
    const rev = (await s.req("POST", `/api/companies/${t!.companyId}/agents`, { name: "Reviewer" })).json() as { id: string };
    const other = (await s.req("POST", `/api/companies/${t!.companyId}/agents`, { name: "Sec" })).json() as { id: string };
    await s.db.update(tickets).set({ systemState: "review", assigneeAgentId: dev.id, branch: `bossman/${s.ticketId}` }).where(eq(tickets.id, s.ticketId));
    await s.db.insert(reviewRequests).values([
      { ticketId: s.ticketId, kind: "code", reviewerAgentId: rev.id, round: 1, status: "pending" },
      { ticketId: s.ticketId, kind: "security", reviewerAgentId: other.id, round: 1, status: "pending" },
    ]);
    await s.review.submit(s.ticketId, { verdict: "approved", reviewer: "Sec", reviewerAgentId: other.id, kind: "security" });
    // BOS-4503 reads the head first (workspace.head). BOS-4147 then reads the branch diff (workspace.diff) to tell whether the
    // ticket changes apps/site/ and needs the per-engine screenshots opened; it must stay after the head read, never replace it.
    expect(s.asked).toEqual(["workspace.head", "workspace.diff"]);
    const [row] = await s.db.select().from(reviewRequests).where(eq(reviewRequests.reviewerAgentId, other.id));
    expect(row).toMatchObject({ status: "approved", head: sha("e"), readHead: sha("e") });
  });
});
