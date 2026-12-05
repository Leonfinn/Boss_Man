// BOS-3681: whether a merged ticket's branch has commits past its recorded merge that aren't merged yet. BOS-3415's shape:
// the recorded merge (e5b9111) is live on the server, but the branch head (8997d7dea) is not merged, so the ticket is only
// partly live. The host's compare of the default branch with the ticket's branch is the answer (a branch tip contained in
// main carries nothing extra). Anything it can't tell reads null, so a reader keeps the old go-live line rather than guess.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { projects, tickets } from "../src/db/schema.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const MERGE = "e5b9111".padEnd(40, "0"); // the recorded merge, on main (live)
const HEAD = "8997d7dea".padEnd(40, "0"); // a later commit on the branch, not merged
const API = "https://api.example.com";

/** A fake GitHub host whose compare of main...branch returns whatever the test queues (or a 404 / an error). */
function fakeHost() {
  const state = { ahead: [] as string[], status: 200, calls: 0 };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    const repo = `${API}/repos/leon/site`;
    if (url.startsWith(`${repo}/compare/`)) {
      state.calls++;
      if (state.status !== 200) return json(state.status, { message: "Branch not found" });
      return json(200, { commits: state.ahead.map((sha) => ({ sha })) });
    }
    return json(404, { message: `no fake for ${url}` });
  }) as typeof globalThis.fetch;
  return { fetch, state };
}

async function setup(opts: { branch?: string | null; merge?: string | null; token?: boolean } = {}) {
  const host = fakeHost();
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: host.fetch });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  await db.update(projects).set({ repoUrl: "https://example.com/leon/site.git", gitHost: "github", gitApiBase: API }).where(eq(projects.id, project.id));
  if (opts.token !== false) {
    const { secret } = (await req("POST", "/api/secrets", { name: "Git", kind: "generic", value: "example-token-value" })).json();
    await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
  }
  const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Work" })).json() as { id: string };
  const branch = opts.branch === undefined ? "bossman/ticket" : opts.branch;
  const mergeCommit = opts.merge === undefined ? MERGE : opts.merge;
  await db.update(tickets).set({ systemState: "review", branch, mergeCommit }).where(eq(tickets.id, t.id));
  return { ...built, db, close, host, req, companyId: company.id, ticketId: t.id };
}

describe("branchHasLaterCommits (BOS-3681)", () => {
  it("is true when the branch has commits past its recorded merge (BOS-3415's shape)", async () => {
    const x = (ctx = await setup());
    x.host.state.ahead = [HEAD];
    expect(await x.review.branchHasLaterCommits(x.ticketId, x.companyId)).toBe(true);
  });

  it("is false when the branch is contained in main (a normal, fully-merged ticket)", async () => {
    const x = (ctx = await setup());
    x.host.state.ahead = [];
    expect(await x.review.branchHasLaterCommits(x.ticketId, x.companyId)).toBe(false);
  });

  it("is false for a branch the host no longer has (deleted after merge)", async () => {
    const x = (ctx = await setup());
    x.host.state.status = 404;
    expect(await x.review.branchHasLaterCommits(x.ticketId, x.companyId)).toBe(false);
  });

  it("is null when it can't tell: any host error, no token, no branch, no merge", async () => {
    const x = (ctx = await setup());
    x.host.state.status = 500;
    expect(await x.review.branchHasLaterCommits(x.ticketId, x.companyId)).toBeNull();
  });

  it("is null without a token (nothing to ask the host with)", async () => {
    const x = (ctx = await setup({ token: false }));
    x.host.state.ahead = [HEAD];
    expect(await x.review.branchHasLaterCommits(x.ticketId, x.companyId)).toBeNull();
  });

  it("is null when the ticket has no branch", async () => {
    const x = (ctx = await setup({ branch: null }));
    x.host.state.ahead = [HEAD];
    expect(await x.review.branchHasLaterCommits(x.ticketId, x.companyId)).toBeNull();
  });

  it("is null when the ticket has no recorded merge", async () => {
    const x = (ctx = await setup({ merge: null }));
    x.host.state.ahead = [HEAD];
    expect(await x.review.branchHasLaterCommits(x.ticketId, x.companyId)).toBeNull();
  });
});
