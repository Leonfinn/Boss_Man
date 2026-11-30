// BOS-3152 (row 110): the owner's own drag and the set_ticket_state path both ask ownerMoveRefusal, and watchingRule is
// the half that decides whether Watching is allowed. watching-state.test.ts covers the sweep, the lane counts and the
// agreement rule; nothing asked watchingRule directly, or checked that a move to the same state is let through unread.
// The break it guards: merged work dragged to Blocked must be refused, and Watching refused for a ticket that has not
// merged, or whose after-merge criteria are all reported.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { tickets } from "../src/db/schema.js";
import { MERGED_BLOCKED_OWNER, WATCHING_OWNER, ownerMoveRefusal, watchingRule } from "../src/services/watching-state.js";

const DAY = 86_400_000;
const PLAIN = { text: "The board shows the new lane wording", after: "merge" as const };

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, answerBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (url: string, payload: unknown) => built.app.inject({ method: "POST", url, headers: { cookie }, payload: payload as object });
  const { company } = (await req("/api/companies", { name: "Move Co" })).json() as { company: { id: string } };
  const project = (await req(`/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  const ticket = async (v: Partial<typeof tickets.$inferInsert>) => (await db.insert(tickets).values({ companyId: company.id, projectId: project.id, title: "Work", ...v }).returning())[0]!;
  const build = await ticket({ systemState: "done", outcome: "completed", mergeCommit: "b".repeat(40) });
  const column = async (state: string) => (await built.work.board(project.id)).columns.find((c) => c.systemState === state)!;
  return { db, ticket, build, column };
}

describe("watchingRule", () => {
  it("says 'merged' while an after-merge criterion is unreported, and null once it is reported", async () => {
    const c = await setup();
    const merged = await c.ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: new Date(Date.now() - DAY), liveAt: new Date(Date.now() - DAY), acceptanceCriteria: [PLAIN] as never, stateNote: null });
    expect(await watchingRule(c.db, merged.id)).toBe("merged");
    const reported = await c.ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: new Date(Date.now() - DAY), liveAt: new Date(Date.now() - DAY), acceptanceCriteria: [PLAIN] as never, stateNote: "1 pass: the lane shows the new wording" });
    expect(await watchingRule(c.db, reported.id)).toBeNull();
  });

  it("says 'check' for a check ticket whose build merged, and null for one whose build has not", async () => {
    const c = await setup();
    const open = await c.ticket({ systemState: "ready" });
    const check = await c.ticket({ systemState: "blocked", checksTicketId: c.build.id });
    const waiting = await c.ticket({ systemState: "blocked", checksTicketId: open.id });
    expect(await watchingRule(c.db, check.id)).toBe("check");
    expect(await watchingRule(c.db, waiting.id)).toBeNull();
  });

  it("says null for a ticket that never merged, and for one that is not there", async () => {
    const c = await setup();
    const plain = await c.ticket({ systemState: "ready" });
    expect(await watchingRule(c.db, plain.id)).toBeNull();
    expect(await watchingRule(c.db, "00000000-0000-0000-0000-000000000000")).toBeNull();
  });
});

describe("ownerMoveRefusal", () => {
  it("refuses Blocked for merged work, by state and by column", async () => {
    const c = await setup();
    const merged = await c.ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: new Date(Date.now() - DAY), acceptanceCriteria: [PLAIN] as never });
    expect(await ownerMoveRefusal(c.db, merged.id, { state: "blocked" })).toBe(MERGED_BLOCKED_OWNER);
    expect(await ownerMoveRefusal(c.db, merged.id, { columnId: (await c.column("blocked")).id })).toBe(MERGED_BLOCKED_OWNER);
  });

  it("refuses Watching for a ticket that has not merged, and allows it for one that has", async () => {
    const c = await setup();
    const plain = await c.ticket({ systemState: "in_progress", acceptanceCriteria: [PLAIN] as never });
    const merged = await c.ticket({ systemState: "in_progress", mergeCommit: "a".repeat(40), mergedAt: new Date(Date.now() - DAY), acceptanceCriteria: [PLAIN] as never });
    expect(await ownerMoveRefusal(c.db, plain.id, { state: "watching" })).toBe(WATCHING_OWNER);
    expect(await ownerMoveRefusal(c.db, merged.id, { state: "watching" })).toBeNull();
  });

  it("lets a move to the state it is already in through without reading the rules", async () => {
    const c = await setup();
    const merged = await c.ticket({ systemState: "blocked", mergeCommit: "a".repeat(40), mergedAt: new Date(Date.now() - DAY), acceptanceCriteria: [PLAIN] as never });
    expect(await ownerMoveRefusal(c.db, merged.id, { state: "blocked" })).toBeNull();
  });

  it("allows a move that breaks neither rule, and a column that names no state", async () => {
    const c = await setup();
    const plain = await c.ticket({ systemState: "review" });
    expect(await ownerMoveRefusal(c.db, plain.id, { state: "done" })).toBeNull();
    expect(await ownerMoveRefusal(c.db, plain.id, { columnId: "00000000-0000-0000-0000-000000000000" })).toBeNull();
  });

  it("lets a ticket that is not there through (a stale drag)", async () => {
    const c = await setup();
    expect(await ownerMoveRefusal(c.db, "00000000-0000-0000-0000-000000000000", { state: "blocked" })).toBeNull();
  });
});
