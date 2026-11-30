// DR-080 step B (BOS-3110): the Board's Watching column, the "Where work stands" strip numbers (watchCounts) and the
// Dashboard's counts all read the stored `watching` state, so they agree by construction. No Blocked card has a merge
// commit, and a merged ticket still in In progress (a failed reading, real work again) is in no watch count.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { tickets } from "../src/db/schema.js";
import { watchCounts } from "../src/services/go-live-note.js";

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
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  return { ...built, db, close, req, company, project };
}

describe("Board, strip and Dashboard read the Watching state (DR-080 step B)", () => {
  it("the Watching column, the strip counts and the Dashboard give one number, and Blocked holds no merged ticket", async () => {
    const c = (ctx = await setup());
    const base = { companyId: c.company.id, projectId: c.project.id };
    const sha = (ch: string) => ch.repeat(40);
    const [build1, build2] = await c.db
      .insert(tickets)
      .values([
        { ...base, title: "Live build", systemState: "watching" as const, mergeCommit: sha("a") },
        { ...base, title: "Held build", systemState: "watching" as const, mergeCommit: sha("b"), goLiveWait: "server" },
      ])
      .returning();
    await c.db.insert(tickets).values([
      // A check ticket whose build is also Watching counts with its build, not again.
      { ...base, title: "Check of live build", systemState: "watching" as const, checksTicketId: build1!.id, checksCriterion: 2 },
      { ...base, title: "Check of held build", systemState: "watching" as const, checksTicketId: build2!.id, checksCriterion: 2 },
      { ...base, title: "Really blocked", systemState: "blocked" as const },
      // Merged, but real work again after a failed reading: in no watch count.
      { ...base, title: "Failed reading", systemState: "in_progress" as const, mergeCommit: sha("c") },
    ]);
    const board = (await c.req("GET", `/api/projects/${c.project.id}/board`)).json() as { columns: Array<{ systemState: string; tickets: Array<{ title: string; mergeCommit?: string | null; countedWithParent?: boolean; goLiveWaiting?: boolean }> }> };
    const col = (state: string) => board.columns.find((x) => x.systemState === state)!;
    const watching = col("watching").tickets;
    expect(watching.map((t) => t.title).sort()).toEqual(["Check of held build", "Check of live build", "Held build", "Live build"]);
    // The strip: each watch once. 2 builds (one held), their 2 checks counted with them.
    const strip = await watchCounts(c.db, c.company.id);
    expect(strip).toEqual({ goLive: 1, watching: 1 });
    expect(watching.filter((t) => !t.countedWithParent).length).toBe(strip.goLive + strip.watching);
    // The Dashboard reads the same two numbers, and counts the real block apart.
    const stats = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json().stats as { watching: number; waitingGoLive: number; blocked: number; waitingLiveCheck: number };
    expect([stats.waitingGoLive, stats.watching]).toEqual([strip.goLive, strip.watching]);
    expect(stats.blocked).toBe(1);
    expect(stats.waitingLiveCheck).toBe(watching.length);
    // No Blocked card has a merge commit, and the merged ticket in In progress is not in the Watching column.
    expect(col("blocked").tickets.filter((t) => t.mergeCommit)).toEqual([]);
    expect(col("blocked").tickets.map((t) => t.title)).toEqual(["Really blocked"]);
    expect(watching.some((t) => t.title === "Failed reading")).toBe(false);
  });
});
