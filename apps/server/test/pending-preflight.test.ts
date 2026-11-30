// BOS-3152 (row 112): pendingPreflight is the half of BOS-3118 that an approval reads before it may start a merge: while
// the ticket's GitHub CI before review is still running on bossman-ci/<ticket>, a merge would cancel it and delete its
// branch. No test named it (the hold itself is covered end to end elsewhere). The break it guards: a started preflight
// with no result read as "nothing pending" (the merge jumps the run), and a long-lost start holding the merge for ever.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkResults, tickets } from "../src/db/schema.js";
import { PREFLIGHT_KIND, PREFLIGHT_STARTED_KIND } from "../src/services/ci-preflight.js";
import { PREFLIGHT_HOLD_MAX_MS, pendingPreflight } from "../src/services/review-holds.js";

const SHA = "c".repeat(40);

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
  const { company } = (await req("/api/companies", { name: "Hold Co" })).json() as { company: { id: string } };
  const project = (await req(`/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  const ticket = async (v: Partial<typeof tickets.$inferInsert> = {}) => (await db.insert(tickets).values({ companyId: company.id, projectId: project.id, title: "Work", ...v }).returning())[0]!;
  const result = async (ticketId: string, kind: string, at: Date, sha = SHA) => (await db.insert(checkResults).values({ companyId: company.id, ticketId, kind, passed: true, at, sha }).returning())[0]!;
  return { db, ticket, result };
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

describe("pendingPreflight", () => {
  it("reports the running preflight (its commit) while it has no result yet", async () => {
    const c = await setup();
    const t = await c.ticket();
    const start = await c.result(t.id, PREFLIGHT_STARTED_KIND, minutesAgo(5));
    expect(await pendingPreflight(c.db, t.id)).toEqual({ id: start.id, commit: SHA });
  });

  it("reports nothing once the preflight of that commit has ended", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.result(t.id, PREFLIGHT_STARTED_KIND, minutesAgo(10));
    await c.result(t.id, PREFLIGHT_KIND, minutesAgo(5));
    expect(await pendingPreflight(c.db, t.id)).toBeNull();
  });

  it("does not let a result for another commit end this one", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.result(t.id, PREFLIGHT_STARTED_KIND, minutesAgo(10));
    await c.result(t.id, PREFLIGHT_KIND, minutesAgo(5), "d".repeat(40));
    expect(await pendingPreflight(c.db, t.id)).toEqual({ id: expect.any(String), commit: SHA });
  });

  it("ignores a start that is older than the hold limit, so a lost run cannot hold a merge for ever", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.result(t.id, PREFLIGHT_STARTED_KIND, new Date(Date.now() - PREFLIGHT_HOLD_MAX_MS - 60_000));
    expect(await pendingPreflight(c.db, t.id)).toBeNull();
  });

  it("reads the newest start when a ticket had more than one", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.result(t.id, PREFLIGHT_STARTED_KIND, minutesAgo(30), "e".repeat(40));
    await c.result(t.id, PREFLIGHT_STARTED_KIND, minutesAgo(2), SHA);
    expect(await pendingPreflight(c.db, t.id)).toEqual({ id: expect.any(String), commit: SHA });
  });

  it("reports nothing for a ticket that never started one", async () => {
    const c = await setup();
    const t = await c.ticket();
    expect(await pendingPreflight(c.db, t.id)).toBeNull();
  });
});
