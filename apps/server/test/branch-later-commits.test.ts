// BOS-3681: whether a merged ticket's branch has commits past its recorded merge that aren't merged yet. BOS-3415's shape:
// the recorded merge (e5b9111) is live on the server, but the branch head (8997d7dea) is not merged, so the ticket is only
// partly live. The ticket branch lives in the runner's shared repo (the server-check merge path pushes only main), so the
// runner's workspace.branchState against the fetched default branch is the answer: inDefaultBranch means the head is inside
// main, commits with inDefaultBranch false mean later unmerged work. It never reopens or diffs a ticket copy; an older
// runner without "branch-state", or anything that can't be told, reads null, never false.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerCommand, WorkspaceBranchState } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { projects, tickets } from "../src/db/schema.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.built.app.close();
  await ctx?.close();
  ctx = undefined;
});

const MERGE = "e5b9111".padEnd(40, "0"); // the recorded merge, on main (live)
const HEAD = "8997d7dea".padEnd(40, "0"); // a later commit on the branch, not merged
const LATER: WorkspaceBranchState = { head: HEAD, inDefaultBranch: false, commits: [{ sha: HEAD, subject: "Later work" }] };
const MERGED: WorkspaceBranchState = { head: HEAD, inDefaultBranch: true, commits: [] };

async function setup(opts: { branch?: string | null; merge?: string | null; runner?: boolean; repo?: boolean; features?: string[] } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  if (opts.repo !== false) await db.update(projects).set({ repoUrl: "https://example.com/leon/site.git", defaultBranch: "main" }).where(eq(projects.id, project.id));
  const state = { branch: LATER as WorkspaceBranchState, fail: false, sent: [] as RunnerCommand[] };
  if (opts.runner !== false) {
    const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    built.runners.connect(
      reg.runnerId,
      (c) => {
        state.sent.push(c);
        if (c.type === "workspace.branchState") {
          const bad = state.fail;
          queueMicrotask(() => built.runners.resolveReply(bad ? { requestId: c.requestId, ok: false, error: "no workspace on this runner" } : { requestId: c.requestId, ok: true, data: state.branch }));
        }
        return true;
      },
      opts.features ?? ["branch-state"],
    );
  }
  const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Work" })).json() as { id: string };
  const branch = opts.branch === undefined ? "bossman/ticket" : opts.branch;
  const mergeCommit = opts.merge === undefined ? MERGE : opts.merge;
  await db.update(tickets).set({ systemState: "review", branch, mergeCommit }).where(eq(tickets.id, t.id));
  return { built, db, close, state, companyId: company.id, ticketId: t.id };
}

describe("branchHasLaterCommits (BOS-3681)", () => {
  it("is true with the unmerged head when the branch has later commits (BOS-3415's shape)", async () => {
    const x = (ctx = await setup());
    expect(await x.built.review.branchHasLaterCommits(x.ticketId, x.companyId)).toEqual({ later: true, head: HEAD });
    // It asks the runner for the branch state against the default branch, not the git host, and never for a diff.
    const ask = x.state.sent.find((c) => c.type === "workspace.branchState");
    expect(ask).toMatchObject({ type: "workspace.branchState", projectId: expect.any(String), ticketId: x.ticketId, baseRef: "main" });
    expect(x.state.sent.map((c) => c.type)).not.toContain("workspace.diff");
  });

  it("is false when the branch head is already inside main (a normal, fully-merged ticket)", async () => {
    const x = (ctx = await setup());
    x.state.branch = MERGED;
    expect(await x.built.review.branchHasLaterCommits(x.ticketId, x.companyId)).toEqual({ later: false, head: HEAD });
  });

  it("is null, never false, when an older runner has no branch-state feature", async () => {
    const x = (ctx = await setup({ features: [] }));
    expect(await x.built.review.branchHasLaterCommits(x.ticketId, x.companyId)).toBeNull();
    expect(x.state.sent).toEqual([]);
  });

  it("is null, never false, when the runner can't be asked: no runner, an error, or a stale base", async () => {
    const noRunner = (ctx = await setup({ runner: false }));
    expect(await noRunner.built.review.branchHasLaterCommits(noRunner.ticketId, noRunner.companyId)).toBeNull();
    await noRunner.built.app.close();
    await noRunner.close();
    ctx = undefined;

    const failed = (ctx = await setup());
    failed.state.fail = true;
    expect(await failed.built.review.branchHasLaterCommits(failed.ticketId, failed.companyId)).toBeNull();
    await failed.built.app.close();
    await failed.close();
    ctx = undefined;

    const stale = (ctx = await setup());
    stale.state.branch = { ...LATER, staleBase: "fetching origin failed" };
    expect(await stale.built.review.branchHasLaterCommits(stale.ticketId, stale.companyId)).toBeNull();
  });

  it("is null when the runner can't say whether the head is in main (not in it and no commits)", async () => {
    const x = (ctx = await setup());
    x.state.branch = { ...LATER, commits: [] };
    expect(await x.built.review.branchHasLaterCommits(x.ticketId, x.companyId)).toBeNull();
  });

  it("is null when the ticket has no branch, no recorded merge, or no repo", async () => {
    const noBranch = (ctx = await setup({ branch: null }));
    expect(await noBranch.built.review.branchHasLaterCommits(noBranch.ticketId, noBranch.companyId)).toBeNull();
    await noBranch.built.app.close();
    await noBranch.close();
    ctx = undefined;

    const noMerge = (ctx = await setup({ merge: null }));
    expect(await noMerge.built.review.branchHasLaterCommits(noMerge.ticketId, noMerge.companyId)).toBeNull();
    await noMerge.built.app.close();
    await noMerge.close();
    ctx = undefined;

    const noRepo = (ctx = await setup({ repo: false }));
    expect(await noRepo.built.review.branchHasLaterCommits(noRepo.ticketId, noRepo.companyId)).toBeNull();
  });
});
