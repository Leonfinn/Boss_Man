// BOS-4656: every page of one review diff stays on the base and head page 1 used. A later page is refused if the
// branch moved, the base can't be read, or the runner returns a different diff; the reviewer starts again from page 1.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

const BASE_A = "a".repeat(40);
const BASE_B = "c".repeat(40);
const HEAD = "b".repeat(40);
const DIFF_TEXT = `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n${Array.from({ length: 40 }, (_, i) => `+line ${i}`).join("\n")}\n`;
const DIFF: WorkspaceDiff = { baseCommit: BASE_A, head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "a.ts", added: 40, removed: 0 }], diff: DIFF_TEXT, truncated: false };

let ctx: Awaited<ReturnType<typeof setup>>;
let answer: (command: Extract<RunnerCommand, { type: "workspace.diff" }>) => WorkspaceDiff | { error: string };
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
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (command) => {
    sent.push(command);
    const ok = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (command as { requestId: string }).requestId, ok: true, data }));
    const fail = (error: string) => queueMicrotask(() => built.runners.resolveReply({ requestId: (command as { requestId: string }).requestId, ok: false, error }));
    if (command.type === "workspace.diff") {
      const r = answer(command);
      if ("error" in r) fail(r.error);
      else ok(r);
    }
    return true;
  });
  const [ticket] = await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Long diff", number: 500, systemState: "review", branch: "bossman/x" }).returning();
  return { ...built, db, close, base, co, ticket: ticket!, sent };
}

beforeEach(async () => {
  answer = (command) => (command.pinnedBase ? DIFF : DIFF);
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

async function call(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId: ctx.co.ceo.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  const r = await c.callTool({ name: "review", arguments: { ticketId: ctx.ticket.id, ...args } });
  const message = r as { content: Array<{ text: string }>; isError?: boolean };
  return { text: message.content[0]?.text ?? "", isError: !!message.isError };
}
const reviewDiff = (args: Record<string, unknown> = {}) => call({ action: "diff", ...args });
const lastDiff = () => ctx.sent.filter((c) => c.type === "workspace.diff").at(-1) as Extract<RunnerCommand, { type: "workspace.diff" }>;

describe("review diff pages stay on one base and head (BOS-4656)", () => {
  it("passes page 1's base and head on a later offset page, and keeps that base even if a fresh diff would differ", async () => {
    // Page 1 returns base A. A fresh (unpinned) diff would now return base B, the drift Rex saw.
    answer = (command) => (command.pinnedBase ? { ...DIFF, baseCommit: command.pinnedBase } : DIFF);
    const first = await reviewDiff();
    expect(first.text).toContain(`Base ${BASE_A.slice(0, 12)}`);
    expect(lastDiff().pinnedBase).toBeUndefined();

    answer = (command) => (command.pinnedBase === BASE_A && command.pinnedHead === HEAD ? DIFF : { ...DIFF, baseCommit: BASE_B, diff: "diff --git a/other.ts b/other.ts\n+other\n" });
    const page2 = await reviewDiff({ offset: 10 });
    expect(page2.isError).toBe(false);
    expect(page2.text).toContain(`Base ${BASE_A.slice(0, 12)}`);
    expect(page2.text).toContain("+line 2");
    expect(page2.text).not.toContain("other.ts");
    expect(lastDiff()).toMatchObject({ pinnedBase: BASE_A, pinnedHead: HEAD });
  });

  it("refuses a later page from another diff and tells the reviewer to start again from page 1", async () => {
    await reviewDiff();
    // An older runner ignores the pin and returns another diff: the server must refuse to render it.
    answer = () => ({ ...DIFF, baseCommit: BASE_B, diff: "diff --git a/other.ts b/other.ts\n+OTHER DIFF\n" });
    const later = await reviewDiff({ offset: 10 });
    expect(later.isError).toBe(true);
    expect(later.text).toContain("This page came from a different diff");
    expect(later.text).toContain("start again from the first page");
    expect(later.text).not.toContain("OTHER DIFF");

    // Starting again with no offset re-pins to the fresh diff.
    await reviewDiff();
    answer = (command) => (command.pinnedBase === BASE_B ? { ...DIFF, baseCommit: BASE_B } : DIFF);
    const freshPage = await reviewDiff({ offset: 10 });
    expect(freshPage.text).toContain(`Base ${BASE_B.slice(0, 12)}`);
  });

  it("refuses an offset when there is no first page on record, without asking the runner", async () => {
    const before = ctx.sent.filter((c) => c.type === "workspace.diff").length;
    const later = await reviewDiff({ offset: 10 });
    expect(later.isError).toBe(true);
    expect(later.text).toContain("no first page on record");
    expect(ctx.sent.filter((c) => c.type === "workspace.diff").length).toBe(before);
  });

  it("passes the runner's refusal to serve a moved branch or unreadable base", async () => {
    await reviewDiff();
    answer = () => ({ error: "The branch moved since the first page of this diff (page 1 read bbbbbbbbbbbb, it is now dddddddddddd). Call review action diff again with no offset to start again from the first page." });
    const later = await reviewDiff({ offset: 10 });
    expect(later.isError).toBe(true);
    expect(later.text).toContain("branch moved since the first page");
    expect(later.text).toContain("start again from the first page");
  });

  it("pages an unchanged long diff with no line missing or repeated, and still reads one file by path", async () => {
    const longDiff = `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n${Array.from({ length: 7000 }, (_, i) => `+line ${i}`).join("\n")}\n`;
    answer = () => ({ ...DIFF, diff: longDiff });
    let offset: number | undefined;
    let joined = "";
    for (let i = 0; i < 10; i++) {
      const r = await reviewDiff(offset === undefined ? {} : { offset });
      expect(r.isError).toBe(false);
      const filesAt = r.text.indexOf("\nFiles:\n");
      const patchStart = r.text.indexOf("\n\n", filesAt) + 2;
      const body = r.text.slice(patchStart);
      const cut = body.indexOf("\n[DIFF CUT HERE");
      const end = body.indexOf("\n[End of the diff");
      if (cut >= 0) {
        joined += body.slice(0, cut);
        offset = Number(/with offset (\d+) for/.exec(body.slice(cut))![1]);
      } else {
        joined += end >= 0 ? body.slice(0, end) : body;
        break;
      }
    }
    expect(joined).toBe(longDiff);

    // Reading one file by path still works under the same pin.
    const byPath = await reviewDiff({ path: "a.ts" });
    expect(byPath.isError).toBe(false);
    expect(byPath.text).toContain("diff --git a/a.ts b/a.ts");
  });

  it("keeps the stale-base warning on later pages of a diff that started from the recorded start", async () => {
    const reason = "fetching origin failed: timed out";
    answer = () => ({ ...DIFF, staleBase: reason });
    const first = await reviewDiff();
    expect(first.text).toContain(`(${reason})`);
    // The pinned runner call returns no staleBase of its own; the server carries page 1's warning forward.
    answer = () => DIFF;
    const page2 = await reviewDiff({ offset: 10 });
    expect(page2.isError).toBe(false);
    expect(page2.text).toContain(`(${reason})`);
    expect(page2.text).toContain("recorded start");
  });
});
