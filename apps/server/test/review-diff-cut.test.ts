// BOS-4661: a big generated snapshot cut out hand-written source from the review diff. The tool must
// name every cut/left-out file on page one, fetch one changed file by path (or say plainly it was cut
// and how to read it), and refuse an approval that doesn't say how unseen hand-written files were read.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, projects, reviewRequests, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { signedInOwner } from "./helpers/owner-session.js";

const SNAP = "apps/server/drizzle/meta/0256_snapshot.json";
const SOURCE = "apps/server/src/feature.ts";
const HEAD = "b".repeat(40);
const section = (path: string, lines: string[]) => `diff --git a/${path} b/${path}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
const BASE: WorkspaceDiff = {
  baseCommit: "a".repeat(40),
  head: HEAD,
  commits: [{ sha: HEAD, subject: "Add feature" }],
  files: [
    { path: SNAP, added: 9000, removed: 0 },
    { path: SOURCE, added: 2, removed: 0 },
  ],
  diff: section(SNAP, ['"snapshot": true']),
  truncated: true,
  cutFiles: [{ path: SNAP, reason: "generated" }],
};
const SOURCE_SECTION = section(SOURCE, ["export const feature = 1;", "export const other = 2;"]);

let ctx: Awaited<ReturnType<typeof setup>>;
const clients: Client[] = [];

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const rev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Rev" })).json() as { id: string };
  const [project] = await db.insert(projects).values({ companyId: co.company.id, name: "Customer app", repoUrl: "https://example.com/app.git" }).returning();
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  const runner = {
    diff: BASE as WorkspaceDiff,
    diffFails: false,
    byPath: { [SOURCE]: { ...BASE, diff: SOURCE_SECTION, truncated: false } } as Record<string, WorkspaceDiff>,
    diffCalls: 0,
    pathCommands: [] as Array<Extract<RunnerCommand, { type: "workspace.diff" }>>,
  };
  const connect = (feats: string[]) => {
    built.runners.connect(
      reg.runnerId,
      (c) => {
        const requestId = (c as { requestId?: string }).requestId;
        if (!requestId) return true;
        const ok = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId, ok: true, data }));
        if (c.type === "workspace.diff") {
          runner.diffCalls++;
          if (c.path) runner.pathCommands.push(c as Extract<RunnerCommand, { type: "workspace.diff" }>);
          if (runner.diffFails) queueMicrotask(() => built.runners.resolveReply({ requestId, ok: false, error: "runner diff timed out" }));
          else ok(c.path ? (runner.byPath[c.path] ?? { ...runner.diff, diff: "", truncated: true }) : runner.diff);
        } else if (c.type === "workspace.head") ok({ head: HEAD });
        else queueMicrotask(() => built.runners.resolveReply({ requestId, ok: false, error: `no reply for ${c.type}` }));
        return true;
      },
      feats,
    );
  };
  connect([]);
  const ticket = async (fields: Record<string, unknown> = {}) => {
    const [t] = await db
      .insert(tickets)
      .values({ companyId: co.company.id, projectId: project!.id, title: "Add feature", systemState: "review", assigneeAgentId: dev.id, branch: "bossman/x", risk: "high", ...fields })
      .returning();
    await db.insert(reviewRequests).values({ ticketId: t!.id, kind: "code", reviewerAgentId: rev.id, round: 1, status: "pending" });
    return t!;
  };
  return { ...built, db, close, base, co, dev, rev, runner, connect, ticket };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

async function agent(agentId: string) {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const review = async (agentId: string, ticketId: string, args: Record<string, unknown>) => textOf(await (await agent(agentId)).callTool({ name: "review", arguments: { ticketId, ...args } }));

describe("BOS-4661: review tool with a cut diff", () => {
  it("names every file cut or left out on page one", async () => {
    const t = await ctx.ticket();
    const out = await review(ctx.rev.id, t.id, { action: "diff" });
    expect(out).toContain("NOT ALL FILES SHOWN");
    expect(out).toContain(`${SNAP} (cut; generated)`);
    expect(out).toContain(`${SOURCE} (left out; hand-written)`);
    expect(out).not.toContain("only generated files were capped");
  });

  it("returns a changed file's diff by path from a runner that can fetch one file, pinned to that diff", async () => {
    ctx.connect(["diff-path"]);
    const t = await ctx.ticket();
    const out = await review(ctx.rev.id, t.id, { action: "diff", path: SOURCE });
    expect(out).toContain("+export const feature = 1;");
    expect(out).toContain("+export const other = 2;");
    expect(out).not.toContain('"snapshot": true');
    expect(ctx.runner.pathCommands.at(-1)).toMatchObject({ path: SOURCE, pinnedBase: BASE.baseCommit, pinnedHead: HEAD });
  });

  it("does not fetch the full diff twice for a path read on an older runner", async () => {
    const t = await ctx.ticket();
    const before = ctx.runner.diffCalls;
    const out = await review(ctx.rev.id, t.id, { action: "diff", path: SOURCE });
    expect(out).toContain("cut the diff before");
    expect(ctx.runner.diffCalls - before).toBe(1);
  });

  it("says plainly a changed file was cut and how to read it on an older runner, never that it isn't in the diff", async () => {
    const t = await ctx.ticket();
    const out = await review(ctx.rev.id, t.id, { action: "diff", path: SOURCE });
    expect(out).toContain("cut the diff before");
    expect(out).toContain(`tickets file "${SOURCE}"`);
    expect(out).toContain("git in the review copy");
    expect(out).not.toContain("No file");
    expect(out).not.toContain("isn't in the diff");
  });

  it("tells an unknown path it is not a changed file, not that it is missing from the diff", async () => {
    ctx.connect(["diff-path"]);
    const t = await ctx.ticket();
    const out = await review(ctx.rev.id, t.id, { action: "diff", path: "apps/server/src/other.ts" });
    expect(out).toContain("not one of this branch's changed files");
    expect(out).toContain(SOURCE);
    expect(out).not.toContain("No file");
  });

  it("refuses an approval when hand-written files were unseen unless the summary names how they were read", async () => {
    const t = await ctx.ticket();
    await review(ctx.rev.id, t.id, { action: "diff" });
    const refused = await review(ctx.rev.id, t.id, { action: "submit", verdict: "approved", summary: "Looks right." });
    expect(refused).toContain("couldn't show in full");
    expect(refused).toContain(SOURCE);
    expect(refused).toContain("Outside the diff:");
    const [row] = await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(row?.status).toBe("pending");

    const ok = await review(ctx.rev.id, t.id, {
      action: "submit",
      verdict: "approved",
      summary: "Looks right.\nOutside the diff: read apps/server/src/feature.ts with git in the review copy.",
    });
    expect(ok).toContain("Approved");
    expect(ok).toContain("owner");
    expect((await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id)))[0]?.status).toBe("approved");
  });

  it("does not refuse an approval when only generated files were left out", async () => {
    ctx.runner.diff = { ...BASE, files: [{ path: SNAP, added: 9000, removed: 0 }], diff: "", truncated: true };
    const t = await ctx.ticket();
    const shown = await review(ctx.rev.id, t.id, { action: "diff" });
    expect(shown).toContain(`${SNAP} (cut; generated)`);
    expect(shown).toContain("only generated files were capped");
    const ok = await review(ctx.rev.id, t.id, { action: "submit", verdict: "approved", summary: "Looks right." });
    expect(ok).toContain("Approved");
    expect(ok).not.toContain("Outside the diff:");
  });

  it("checks every agent approval, not only the one that completes the round, even when the reviewer never opened the diff", async () => {
    const [rev2] = await ctx.db.insert(agents).values({ companyId: ctx.co.company.id, name: "Infra Rev", role: "worker", agentKind: "claude" }).returning();
    const [rev3] = await ctx.db.insert(agents).values({ companyId: ctx.co.company.id, name: "Sec Rev", role: "worker", agentKind: "claude" }).returning();
    const t = await ctx.ticket();
    await ctx.db.insert(reviewRequests).values([
      { ticketId: t.id, kind: "infra", reviewerAgentId: rev2!.id, round: 1, status: "pending" },
      { ticketId: t.id, kind: "security", reviewerAgentId: rev3!.id, round: 1, status: "pending" },
    ]);
    // The first reviewer has not read the diff and will not complete the round; the refusal must still apply.
    const first = await review(ctx.rev.id, t.id, { action: "submit", verdict: "approved", summary: "Looks right." });
    expect(first).toContain("couldn't show in full");
    expect(first).toContain(SOURCE);
    const second = await review(rev2!.id, t.id, { action: "submit", verdict: "approved", summary: "Looks right." });
    expect(second).toContain("couldn't show in full");
    expect(second).toContain(SOURCE);
    // With the note, the first approval is recorded and waits for the others.
    const ok = await review(ctx.rev.id, t.id, {
      action: "submit",
      verdict: "approved",
      summary: "Looks right.\nOutside the diff: read apps/server/src/feature.ts with git in the review copy.",
    });
    expect(ok).toContain("waiting for the other reviews");
    expect((await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id))).find((r) => r.kind === "code")?.status).toBe("approved");
  });

  it("checks an agent approval with no review rows, as the CEO does", async () => {
    const t = await ctx.ticket();
    await ctx.db.delete(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    const refused = await review(ctx.co.ceo.id, t.id, { action: "submit", verdict: "approved", summary: "Looks right." });
    expect(refused).toContain("couldn't show in full");
    expect(refused).toContain(SOURCE);
    const ok = await review(ctx.co.ceo.id, t.id, {
      action: "submit",
      verdict: "approved",
      summary: "Looks right.\nOutside the diff: read apps/server/src/feature.ts with git in the review copy.",
    });
    expect(ok).not.toContain("couldn't show in full");
    expect(ok).toContain("Approved");
  });

  it("refuses approval with a retry message when the diff cannot be read at submit", async () => {
    // Head still reads (branch-head), but the diff fails: the check must refuse rather than treat it as nothing missing.
    ctx.connect(["branch-head"]);
    ctx.runner.diffFails = true;
    const t = await ctx.ticket();
    const out = await review(ctx.rev.id, t.id, { action: "submit", verdict: "approved", summary: "Looks right." });
    expect(out).toContain("Couldn't read the branch's diff");
    expect((await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id)))[0]?.status).toBe("pending");
  });

  it("uses the reviewer's recorded read when the diff cannot be re-read at submit", async () => {
    ctx.connect(["branch-head"]);
    const t = await ctx.ticket();
    // The first read showed hand-written files left out: a later submit must still refuse without the note.
    await review(ctx.rev.id, t.id, { action: "diff" });
    ctx.runner.diffFails = true;
    const refused = await review(ctx.rev.id, t.id, { action: "submit", verdict: "approved", summary: "Looks right." });
    expect(refused).toContain("couldn't show in full");
    expect(refused).toContain(SOURCE);
    expect((await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id)))[0]?.status).toBe("pending");
    // With the note the remembered read is enough even though the runner still won't return the diff.
    const ok = await review(ctx.rev.id, t.id, {
      action: "submit",
      verdict: "approved",
      summary: "Looks right.\nOutside the diff: read apps/server/src/feature.ts with git in the review copy.",
    });
    expect(ok).toContain("Approved");
    expect((await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id)))[0]?.status).toBe("approved");
  });

  it("does not need the diff again at submit when the recorded read left no hand-written files out", async () => {
    ctx.connect(["branch-head"]);
    ctx.runner.diff = { ...BASE, files: [{ path: SNAP, added: 9000, removed: 0 }], diff: "", truncated: true };
    const t = await ctx.ticket();
    await review(ctx.rev.id, t.id, { action: "diff" });
    // A fresh full diff now reports a hand-written file left out; submit must use the recorded read for this head.
    ctx.runner.diff = BASE;
    const ok = await review(ctx.rev.id, t.id, { action: "submit", verdict: "approved", summary: "Looks right." });
    expect(ok).toContain("Approved");
    expect(ok).not.toContain("Outside the diff:");
  });

  it("does not treat a source file quoting the cut marker as cut", async () => {
    const markerSource = section(SOURCE, ['export const PREFIX = "[diff cut by the runner";', "export const other = 2;"]);
    ctx.runner.diff = { ...BASE, files: [{ path: SOURCE, added: 2, removed: 0 }], diff: markerSource, truncated: false, cutFiles: [] };
    const t = await ctx.ticket();
    const shown = await review(ctx.rev.id, t.id, { action: "diff" });
    expect(shown).not.toContain("NOT ALL FILES SHOWN");
    const ok = await review(ctx.rev.id, t.id, { action: "submit", verdict: "approved", summary: "Looks right." });
    expect(ok).toContain("Approved");
    expect(ok).not.toContain("Outside the diff:");
  });

  it("shows the part of a cut hand-written file that was returned, with a cut note, instead of discarding it", async () => {
    ctx.connect(["diff-path"]);
    ctx.runner.byPath[SOURCE] = { ...BASE, files: BASE.files, diff: SOURCE_SECTION, truncated: true, cutFiles: [{ path: SOURCE, reason: "size" }] };
    const t = await ctx.ticket();
    const out = await review(ctx.rev.id, t.id, { action: "diff", path: SOURCE });
    expect(out).toContain("+export const feature = 1;");
    expect(out).toContain("NOT shown in full");
    expect(out).not.toContain("cut the diff before");
  });
});
