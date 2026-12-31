// BOS-2511 (DR-075): set_ticket_state review refuses a screen change without a real-browser render test and seeded
// before/after screenshots, unless noVisualChange says why; the reason is kept in the state note for the reviewer.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { addPngText, SCREENSHOT_MARKER_KEY, SCREENSHOT_MARKER_SEEDED } from "../../../scripts/png-marker.mjs";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { ticketImages, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

const BASE: WorkspaceDiff = { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Lane age" }], files: [], diff: "", truncated: false };
const BOARD = "apps/web/src/pages/Board.tsx";
const TEST = "apps/web/test/lane-age-render.test.tsx";
const LAYOUT: WorkspaceDiff = { ...BASE, files: [{ path: BOARD, added: 1, removed: 0 }], diff: [`diff --git a/${BOARD} b/${BOARD}`, '+      <span className="mono state-age">{age}</span>'].join("\n") };
const WITH_TEST: WorkspaceDiff = { ...LAYOUT, files: [...LAYOUT.files, { path: TEST, added: 1, removed: 0 }], diff: `${LAYOUT.diff}\ndiff --git a/${TEST} b/${TEST}\n+  it("one line tall", () => {});` };
const HANDLER: WorkspaceDiff = { ...BASE, files: [{ path: BOARD, added: 1, removed: 0 }], diff: [`diff --git a/${BOARD} b/${BOARD}`, "+  const onOpen = () => setOpen(true);"].join("\n") };
// The test's whole file at the head: the BOS-1078 template counts; a jsdom test with a geometry call doesn't.
const BROWSER_TEST = readFileSync(new URL("../../web/test/merge-queue-held-render.test.tsx", import.meta.url), "utf8");
const JSDOM_TEST = 'import "../src/styles.css";\nit("fits", () => { expect(el.getBoundingClientRect().height).toBe(0); });';
// A 1x1 PNG; the marked copy is what scripts/screenshot.mjs --api writes.
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082", "hex");
const SEEDED = addPngText(PNG, SCREENSHOT_MARKER_KEY, SCREENSHOT_MARKER_SEEDED);

let ctx: Awaited<ReturnType<typeof setup>>;
const clients: Client[] = [];

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const withRepo = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${withRepo.id}`, { repoUrl: "https://github.com/example/customer-app.git" });
  const noRepo = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Notes" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  const runner = { diff: LAYOUT, diffFails: false, byPath: {} as Record<string, WorkspaceDiff>, testText: BROWSER_TEST as string | null, pathCommands: [] as Array<Extract<RunnerCommand, { type: "workspace.diff" }>> };
  built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "workspace.diff" && c.path) runner.pathCommands.push(c as Extract<RunnerCommand, { type: "workspace.diff" }>);
    if (c.type === "workspace.diff")
      queueMicrotask(() =>
        built.runners.resolveReply(
          runner.diffFails
            ? { requestId: c.requestId, ok: false, error: "no workspace or branch" }
            : { requestId: c.requestId, ok: true, data: c.path ? (runner.byPath[c.path] ?? { ...runner.diff, diff: "", truncated: true }) : runner.diff },
        ),
      );
    if (c.type === "workspace.file")
      queueMicrotask(() => built.runners.resolveReply(runner.testText === null ? { requestId: c.requestId, ok: false, error: "no such file" } : { requestId: c.requestId, ok: true, data: { text: runner.testText, truncated: false, from: "branch" } }));
    if (c.type === "workspace.migrations") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { needed: false, reason: "No other branch uses this ticket's migration numbers." } }));
    return true;
  }, ["diff-path"]);
  const ticket = async (projectId = withRepo.id) =>
    (await db.insert(tickets).values({ companyId: co.company.id, projectId, title: "Lane age on the board", systemState: "in_progress", assigneeAgentId: dev.id, branch: "bossman/x" }).returning())[0]!;
  const shot = (ticketId: string, caption: string, o: { bytes?: Buffer; byAgent?: boolean; createdAt?: Date } = {}) => {
    const bytes = o.bytes ?? SEEDED;
    return db.insert(ticketImages).values({ companyId: co.company.id, ticketId, name: "shot.png", caption, type: "image/png", size: bytes.length, bytes, agentId: o.byAgent === false ? null : dev.id, ...(o.createdAt ? { createdAt: o.createdAt } : {}) });
  };
  return { ...built, db, close, base, co, dev, noRepo, runner, ticket, shot };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

async function agent() {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId: ctx.dev.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const toReview = async (id: string, extra: Record<string, unknown> = {}) => textOf(await (await agent()).callTool({ name: "set_ticket_state", arguments: { ticketId: id, state: "review", summary: "Built it. New words: none", surfaces: "Board lane header", ...extra } }));
const stateOf = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;

describe("BOS-2511: a screen change at the move to review", () => {
  it("is refused with neither the render test nor the screenshots, naming both, the tools and the way out", async () => {
    const t = await ctx.ticket();
    const out = await toReview(t.id);
    for (const s of ["real-browser check before review", BOARD, "render test", "scripts/screenshot.mjs", "docs/28-browser-checks.md", "merge-queue-held-render.test.tsx", "noVisualChange"]) expect(out).toContain(s);
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
  });

  it("moves with a real-browser render test and seeded before/after screenshots", async () => {
    const t = await ctx.ticket();
    ctx.runner.diff = WITH_TEST;
    await ctx.shot(t.id, "Board before, 1667 px");
    await ctx.shot(t.id, "Board after, 1667 px");
    await toReview(t.id);
    expect((await stateOf(t.id)).systemState).toBe("review");
  });

  it("refuses a jsdom test (whole file read at the head), and a test file the runner can't read", async () => {
    const t = await ctx.ticket();
    ctx.runner.diff = WITH_TEST;
    await ctx.shot(t.id, "Board before");
    await ctx.shot(t.id, "Board after");
    ctx.runner.testText = JSDOM_TEST;
    expect(await toReview(t.id)).toContain(`${TEST} doesn't`);
    ctx.runner.testText = null;
    expect(await toReview(t.id)).toContain(`couldn't read ${TEST}`);
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
  });

  it("refuses shots without the screenshot.mjs mark (a mock-up), the owner's paste, or from before the ticket started", async () => {
    const t = await ctx.ticket();
    ctx.runner.diff = WITH_TEST;
    await ctx.shot(t.id, "Board before");
    await ctx.shot(t.id, "Board after", { bytes: PNG });
    expect(await toReview(t.id)).toContain("1 picture attached don't count");
    await ctx.shot(t.id, "Board after", { byAgent: false });
    await ctx.shot(t.id, "Board after", { createdAt: new Date(Date.now() - 24 * 3600_000) });
    expect(await toReview(t.id)).toContain('Missing: "before" and "after" screenshots');
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
  });

  it("BOS-4661: still checks a screen file the runner left out after a large snapshot", async () => {
    const t = await ctx.ticket();
    const snapshot = "apps/server/drizzle/meta/0256_snapshot.json";
    ctx.runner.diff = {
      ...BASE,
      files: [
        { path: snapshot, added: 9000, removed: 0 },
        { path: BOARD, added: 1, removed: 0 },
      ],
      diff: `diff --git a/${snapshot} b/${snapshot}\n+  "snapshot": true\n`,
      truncated: true,
    };
    const section = (lines: string[]) => ({ ...BASE, files: ctx.runner.diff.files, diff: [`diff --git a/${BOARD} b/${BOARD}`, ...lines].join("\n"), truncated: false });
    // A layout edit is refused even though the snapshot filled the full diff.
    ctx.runner.byPath[BOARD] = section(['+      <span className="mono state-age">{age}</span>']);
    const refused = await toReview(t.id);
    expect(refused).toContain("real-browser check before review");
    expect(refused).toContain(BOARD);
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
    expect(ctx.runner.pathCommands.length).toBeGreaterThan(0);
    for (const c of ctx.runner.pathCommands) expect(c).toMatchObject({ pinnedBase: BASE.baseCommit, pinnedHead: BASE.head });
    // A handler-only edit in the same hidden file reads its lines and needs no render check.
    ctx.runner.byPath[BOARD] = section(["+  const onOpen = () => setOpen(true);"]);
    await toReview(t.id, { surfaces: "Board card" });
    expect((await stateOf(t.id)).systemState).toBe("review");
  });

  it("BOS-4661: re-fetches a screen file the runner cut partway through for size", async () => {
    const t = await ctx.ticket();
    const snapshot = "apps/server/drizzle/meta/0256_snapshot.json";
    // The screen file's section is present but stops before the JSX line; cutFiles names it as cut for size.
    ctx.runner.diff = {
      ...BASE,
      files: [
        { path: snapshot, added: 9000, removed: 0 },
        { path: BOARD, added: 2, removed: 0 },
      ],
      diff: `diff --git a/${snapshot} b/${snapshot}\n+  "snapshot": true\n\ndiff --git a/${BOARD} b/${BOARD}\n--- /dev/null\n+++ b/${BOARD}\n@@ -0,0 +1,2 @@\n+  const age = 1;\n`,
      truncated: true,
      cutFiles: [
        { path: snapshot, reason: "generated" },
        { path: BOARD, reason: "size" },
      ],
    };
    ctx.runner.byPath[BOARD] = {
      ...BASE,
      files: ctx.runner.diff.files,
      diff: [`diff --git a/${BOARD} b/${BOARD}`, "--- /dev/null", `+++ b/${BOARD}`, "@@ -0,0 +1,2 @@", "+  const age = 1;", '+      <span className="mono state-age">{age}</span>'].join("\n"),
      truncated: false,
    };
    const refused = await toReview(t.id);
    expect(refused).toContain("real-browser check before review");
    expect(refused).toContain(BOARD);
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
  });

  it("moves with noVisualChange, keeping the reason in the state note", async () => {
    const t = await ctx.ticket();
    await toReview(t.id, { noVisualChange: "only the aria-label wording changed" });
    const row = await stateOf(t.id);
    expect(row.systemState).toBe("review");
    expect(row.stateNote).toContain("No visual change (author's reason): only the aria-label wording changed");
  });

  it("refuses a too-short noVisualChange and one given with another state", async () => {
    const t = await ctx.ticket();
    expect(await toReview(t.id, { noVisualChange: "n/a" })).toMatch(/at least 10/);
    const out = textOf(await (await agent()).callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "in_progress", noVisualChange: "only the handler changed" } }));
    expect(out).toContain("noVisualChange goes with state review");
  });

  it("BOS-3094: refuses noVisualChange while a criterion asking for before and after screenshots isn't marked pass", async () => {
    const t = await ctx.ticket();
    await ctx.db.update(tickets).set({ acceptanceCriteria: ["Before and after screenshots of the board are attached"] }).where(eq(tickets.id, t.id));
    const out = await toReview(t.id, { noVisualChange: "only the aria-label wording changed", summary: "1 fail: no shots yet. New words: none" });
    expect(out).toContain("acceptance criteria ask for before and after screenshots");
    expect(out).toContain("screenshot.mjs --api (and --before");
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
    await toReview(t.id, { noVisualChange: "only the aria-label wording changed", summary: "1 pass: shots attached. New words: none" });
    expect((await stateOf(t.id)).systemState).toBe("review");
  });

  it("leaves a handler-only page edit, a project without a repo and an unreadable diff alone", async () => {
    ctx.runner.diff = HANDLER;
    const a = await ctx.ticket();
    await toReview(a.id);
    expect((await stateOf(a.id)).systemState).toBe("review");

    ctx.runner.diff = LAYOUT;
    const b = await ctx.ticket(ctx.noRepo.id);
    await toReview(b.id);
    expect((await stateOf(b.id)).systemState).toBe("review");

    ctx.runner.diffFails = true;
    const c = await ctx.ticket();
    const out = await toReview(c.id);
    expect((await stateOf(c.id)).systemState).toBe("review");
    expect(out).toContain("screen-change check (BOS-2511) was skipped");
  });
});

// BOS-3283: a term the branch adds to owner-terms.ts is read from the branch's own copy of the file.
describe("BOS-3283: New words at the move to review", () => {
  const TERMS = "packages/shared/src/owner-terms.ts";
  const ADDED = 'export const OWNER_TERMS = [\n  {\n    id: "velocity",\n    term: "Velocity",\n    meaning: "How many points a team finishes in a week.",\n    pattern: /\\bvelocity\\b/i,\n  },\n];';
  const move = (id: string, words: string) => toReview(id, { summary: `Built it. New words: ${words}` });

  it("takes a word the branch adds with a plain meaning, and refuses one in neither list", async () => {
    ctx.runner.diff = { ...HANDLER, files: [...HANDLER.files, { path: TERMS, added: 6, removed: 0 }] };
    ctx.runner.testText = ADDED;
    const t = await ctx.ticket();
    expect(await move(t.id, "gizmo")).toMatch(/"gizmo".*not in the owner terms list/);
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
    await move(t.id, "velocity");
    expect((await stateOf(t.id)).systemState).toBe("review");
  });

  it("refuses the word when the branch leaves owner-terms.ts alone, or its copy can't be read", async () => {
    ctx.runner.diff = HANDLER;
    ctx.runner.testText = ADDED;
    const t = await ctx.ticket();
    expect(await move(t.id, "velocity")).toMatch(/not in the owner terms list/);
    ctx.runner.diff = { ...HANDLER, files: [...HANDLER.files, { path: TERMS, added: 6, removed: 0 }] };
    ctx.runner.testText = null;
    expect(await move(t.id, "velocity")).toMatch(/not in the owner terms list/);
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
  });
});

describe("BOS-2733: a Surfaces line at the move to review", () => {
  it("refuses owner-facing code without surfaces, saying what to add", async () => {
    ctx.runner.diff = HANDLER;
    const t = await ctx.ticket();
    const out = await toReview(t.id, { surfaces: undefined });
    expect(out).toContain("needs a surfaces line");
    expect(out).toContain(BOARD);
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
  });

  it("moves with surfaces and keeps the line in the state note", async () => {
    ctx.runner.diff = HANDLER;
    const t = await ctx.ticket();
    await toReview(t.id, { surfaces: "Board card, Ticket page header" });
    const row = await stateOf(t.id);
    expect(row.systemState).toBe("review");
    expect(row.stateNote).toContain("Surfaces: Board card, Ticket page header");
  });

  it("does not ask a test-only branch, a project without a repo, or an unreadable diff", async () => {
    ctx.runner.diff = { ...BASE, files: [{ path: TEST, added: 1, removed: 0 }], diff: `diff --git a/${TEST} b/${TEST}\n+  it("x", () => {});` };
    const a = await ctx.ticket();
    await toReview(a.id, { surfaces: undefined });
    expect((await stateOf(a.id)).systemState).toBe("review");

    ctx.runner.diff = HANDLER;
    const b = await ctx.ticket(ctx.noRepo.id);
    await toReview(b.id, { surfaces: undefined });
    expect((await stateOf(b.id)).systemState).toBe("review");

    ctx.runner.diffFails = true;
    const c = await ctx.ticket();
    await toReview(c.id, { surfaces: undefined });
    expect((await stateOf(c.id)).systemState).toBe("review");
  });

  it("doesn't refuse a ticket already in review that is moved to review again", async () => {
    ctx.runner.diff = HANDLER;
    const t = await ctx.ticket();
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, t.id));
    const out = await toReview(t.id, { surfaces: undefined });
    expect(out).not.toContain("needs a surfaces line");
    expect((await stateOf(t.id)).systemState).toBe("review");
  });

  it("refuses a too-short line and one given with another state", async () => {
    ctx.runner.diff = HANDLER;
    const t = await ctx.ticket();
    expect(await toReview(t.id, { surfaces: "Board" })).toMatch(/at least 10/);
    const out = textOf(await (await agent()).callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "in_progress", surfaces: "Board card, Ticket page" } }));
    expect(out).toContain("surfaces goes with state review");
  });
});

// BOS-3472 point 5: a figures card change asks for one real-data reading, the same way surfaces is asked for.
const SPEND = "apps/web/src/pages/SpendReport.tsx";
const FIGURES: WorkspaceDiff = { ...BASE, files: [{ path: SPEND, added: 1, removed: 0 }], diff: [`diff --git a/${SPEND} b/${SPEND}`, "+  const onOpen = () => setOpen(true);"].join("\n") };
const READING = "Spend page, last 30 days: $41.20 + $0.00 = $41.20, leftover 0%";

describe("BOS-3472: a figures reading at the move to review", () => {
  it("refuses a figures card change without a reading, with the shape to give", async () => {
    ctx.runner.diff = FIGURES;
    const t = await ctx.ticket();
    const out = await toReview(t.id);
    expect(out).toContain("changes a figures card");
    expect(out).toContain(SPEND);
    expect(out).toContain("parts + leftover = total, leftover N%");
    expect((await stateOf(t.id)).systemState).toBe("in_progress");
  });

  it("moves with a reading and keeps it in the state note", async () => {
    ctx.runner.diff = FIGURES;
    const t = await ctx.ticket();
    await toReview(t.id, { figuresReading: READING });
    const row = await stateOf(t.id);
    expect(row.systemState).toBe("review");
    expect(row.stateNote).toContain(`Figures reading: ${READING}`);
  });

  it("counts a reading already in the summary, and does not ask a branch that changes no figures card", async () => {
    ctx.runner.diff = FIGURES;
    const a = await ctx.ticket();
    await toReview(a.id, { summary: `Built it. New words: none. ${READING}` });
    expect((await stateOf(a.id)).systemState).toBe("review");

    ctx.runner.diff = HANDLER;
    const b = await ctx.ticket();
    await toReview(b.id);
    expect((await stateOf(b.id)).systemState).toBe("review");
  });

  it("refuses a reading without a leftover share, and one given with another state", async () => {
    ctx.runner.diff = FIGURES;
    const t = await ctx.ticket();
    expect(await toReview(t.id, { figuresReading: "looked fine on the live server" })).toContain("parts + leftover = total, leftover N%");
    const out = textOf(await (await agent()).callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "in_progress", figuresReading: READING } }));
    expect(out).toContain("figuresReading goes with state review");
  });
});
