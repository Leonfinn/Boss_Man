// BOS-4333: review.diff (and review.migrations, which also locks the repo and fetches origin) must allow 60 s
// like the other workspace.diff runner calls, not the 15 s default that cut off reviewers when reopening or fetching
// a workspace took longer than 15 s.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { projects, tickets } from "../src/db/schema.js";
import { RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS } from "../src/services/runners.js";

const DIFF: WorkspaceDiff = {
  baseCommit: "a".repeat(40),
  head: "b".repeat(40),
  tree: "c".repeat(40),
  commits: [{ sha: "b".repeat(40), subject: "Slow diff" }],
  files: [{ path: "apps/server/src/services/review-rounds.ts", added: 1, removed: 1 }],
  diff: "diff --git a/x b/x",
  truncated: false,
};

let ctx: { app: { close: () => Promise<unknown> }; close: () => Promise<void> } | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(feats: string[] = []) {
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
  });
  ctx = { app: built.app, close };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "owner", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const reg = (await req("POST", `/api/companies/${companyId}/runner`)).json() as { runnerId: string };
  const [project] = await db.insert(projects).values({ companyId, name: "App", repoUrl: "https://example.com/app.git" }).returning();
  const [ticket] = await db.insert(tickets).values({ companyId, projectId: project!.id, title: "Slow review diff", branch: "bossman/slow" }).returning();

  let onRequest: ((cmd: RunnerCommand & { requestId: string }) => void) | null = null;
  built.runners.connect(
    reg.runnerId,
    (c) => {
      const requestId = (c as { requestId?: string }).requestId;
      if (requestId) onRequest?.(c as RunnerCommand & { requestId: string });
      return true;
    },
    feats,
  );

  const nextRequest = () =>
    new Promise<RunnerCommand & { requestId: string }>((resolve) => {
      onRequest = (cmd) => {
        onRequest = null;
        resolve(cmd);
      };
    });

  return { review: built.review, runners: built.runners, ticketId: ticket!.id, nextRequest };
}

describe("review workspace request 60 s timeout (BOS-4333)", () => {
  it("keeps waiting past 15 s and returns a slow workspace.diff that answers within 60 s", async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const asked = s.nextRequest();
    const pending = s.review.diff(s.ticketId);
    const cmd = await asked;
    expect(cmd.type).toBe("workspace.diff");

    // Past the old 15 s default, still well within the 60 s limit.
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);

    s.runners.resolveReply({ requestId: cmd.requestId, ok: true, data: DIFF });
    await expect(pending).resolves.toEqual(DIFF);
  });

  it("times out workspace.diff after the 60 s limit when the runner stays silent", async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const asked = s.nextRequest();
    const pending = s.review.diff(s.ticketId);
    const rejection = expect(pending).rejects.toThrow("The runner didn't answer in time.");
    const cmd = await asked;
    expect(cmd.type).toBe("workspace.diff");

    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS - 1_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
  });

  it("gives a one-file diff the same 60 s limit when fetching takes over 15 s", async () => {
    const s = await setup(["diff-path"]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const asked = s.nextRequest();
    const pending = s.review.diffPath(s.ticketId, "apps/server/src/services/review-rounds.ts");
    const cmd = await asked;
    expect(cmd.type).toBe("workspace.diff");
    expect((cmd as Extract<RunnerCommand, { type: "workspace.diff" }>).path).toBe("apps/server/src/services/review-rounds.ts");

    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);

    s.runners.resolveReply({ requestId: cmd.requestId, ok: true, data: DIFF });
    await expect(pending).resolves.toMatchObject({ truncated: false });
  });

  it("gives workspace.migrations the same 60 s limit when fetching takes over 15 s", async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const asked = s.nextRequest();
    const pending = s.review.migrations(s.ticketId);
    const cmd = await asked;
    expect(cmd.type).toBe("workspace.migrations");

    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);

    const answer = { needed: false, reason: "No other branch uses this ticket's migration numbers." };
    s.runners.resolveReply({ requestId: cmd.requestId, ok: true, data: answer });
    await expect(pending).resolves.toEqual(answer);
  });
});
