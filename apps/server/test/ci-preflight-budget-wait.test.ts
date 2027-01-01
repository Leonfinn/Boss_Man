// BOS-4423: what the ticket and board routes say while the push before review waits for GitHub write budget, on the app's
// own wiring. A fake runner and a fake GitHub; made-up refs and token.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { checkJobs, tickets } from "../src/db/schema.js";

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
beforeAll(async () => {
  shared = await sharedDatabase();
});
afterAll(async () => {
  await app?.app.close();
  await shared.close();
});

const HEAD = "c".repeat(40);
const DIFF: WorkspaceDiff = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "apps/runner/Dockerfile", added: 1, removed: 0 }], diff: "diff --git a/apps/runner/Dockerfile b/apps/runner/Dockerfile", truncated: false };
const WAITING = /^waiting for GitHub budget, next slot at \d\d:\d\d UTC$/;

describe("BOS-4423: the ticket says a push before review waits for GitHub budget", () => {
  it("returns the wait with the ticket and the board while the push waits, and not after the slot opens or a cancel", async () => {
    const { db } = shared;
    const built = (app = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws", fetch: async () => Response.json({ total_count: 0, workflow_runs: [], check_runs: [], statuses: [] }) }));
    const cookie = await signedInOwner(db);
    const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
    const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
    const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
    await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example-org/customer-app.git", githubCi: "every_merge", githubWritesPerHour: 1 });
    const { secret } = (await req("POST", "/api/secrets", { name: "Git", kind: "generic", value: "made-up-token-value" })).json() as { secret: { id: string } };
    await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
    const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
    const sent: string[] = [];
    built.runners.connect(reg.runnerId, (c: RunnerCommand) => {
      const x = c as unknown as { requestId?: string; phase?: string; commit?: string };
      if (!x.requestId) return true;
      const answer = (): unknown => {
        if (c.type === "workspace.diff") return DIFF;
        if (c.type === "workspace.carried") return { carried: [] };
        if (c.type !== "workspace.merge") return {};
        if (x.phase === "prepare") return { status: "prepared", commit: "f".repeat(40), tree: "9".repeat(40), targetSha: "1".repeat(40), branchSha: HEAD };
        sent.push(x.commit ?? "");
        return { status: "published", branch: "bossman-ci/x", commit: x.commit, hasWorkflows: true };
      };
      const data = answer();
      queueMicrotask(() => built.runners.resolveReply({ requestId: x.requestId!, ok: true, data }));
      return true;
    }, ["ci-publish", "ci-publish-scan"]);
    // The one write the cap allows this hour.
    await built.githubWrites.run({ kind: "push", token: "GIT_TOKEN", companyId: company.id }, async () => "used");

    const checking = async (title: string) => {
      const { id } = (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
      await db.update(tickets).set({ checkHoldAt: new Date() }).where(eq(tickets.id, id));
      await db.insert(checkJobs).values({ companyId: company.id, projectId: project.id, ticketId: id, kind: "pre_review", scope: "quick", commit: HEAD, tree: "tree-head", state: "passed", requestedBy: worker.id });
      const [row] = await db.select().from(tickets).where(eq(tickets.id, id));
      return row!;
    };
    const onTicket = async (id: string) => ((await req("GET", `/api/tickets/${id}`)).json() as { githubBudgetWait: string | null }).githubBudgetWait;
    const onBoard = async (id: string) => ((await req("GET", `/api/projects/${project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; githubBudgetWait: string | null }> }> }).columns.flatMap((c) => c.tickets).find((t) => t.id === id)?.githubBudgetWait;
    const waits = (id: string) => vi.waitFor(async () => expect(await onTicket(id)).toMatch(WAITING), { timeout: 10_000 });

    const first = await checking("Slot opens");
    await built.ciPreflight.start(first, worker.id, DIFF);
    await waits(first.id);
    expect(await onBoard(first.id)).toMatch(WAITING);
    expect(sent).toEqual([]);
    // The cap is raised through Settings (PATCH /api/projects/:id), so the slot opens at once and the line clears.
    const raised = await req("PATCH", `/api/projects/${project.id}`, { githubWritesPerHour: 2 });
    expect(raised.statusCode).toBe(200);
    await vi.waitFor(() => expect(sent.length).toBe(1), { timeout: 10_000 });
    expect(await onTicket(first.id)).toBeNull();

    const second = await checking("Cancelled");
    await built.ciPreflight.start(second, worker.id, DIFF);
    await waits(second.id);
    await req("PATCH", `/api/projects/${project.id}`, { githubCi: "off" });
    await vi.waitFor(async () => expect(await onTicket(second.id)).toBeNull(), { timeout: 10_000 });
    expect(await onBoard(second.id)).toBeNull();
    expect(sent.length).toBe(1);

    // Archiving a sibling project whose stricter cap held the company back also refreshes caps and releases the queued push.
    const stricter = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Stricter cap" })).json() as { id: string };
    expect((await req("PATCH", `/api/projects/${project.id}`, { githubCi: "every_merge", githubWritesPerHour: 5 })).statusCode).toBe(200);
    expect((await req("PATCH", `/api/projects/${stricter.id}`, { githubWritesPerHour: 2 })).statusCode).toBe(200);
    const third = await checking("Stricter project archived");
    await built.ciPreflight.start(third, worker.id, DIFF);
    await waits(third.id);
    expect(sent.length).toBe(1);
    expect((await req("PATCH", `/api/projects/${stricter.id}`, { archived: true })).statusCode).toBe(200);
    await vi.waitFor(() => expect(sent.length).toBe(2), { timeout: 10_000 });
    expect(await onTicket(third.id)).toBeNull();
  }, 60_000);
});
