// BOS-3077: the ticket page's wait line needs checksParentMerged for a split-out check ticket (no merge of its own),
// or the page shows only a red "Blocked" while the Board puts it in "Merged, watching". On the old code the detail
// route never sent the field, so the first expect below fails (undefined).
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { tickets } from "../src/db/schema.js";

let server: { built: Awaited<ReturnType<typeof buildApp>>; db: Awaited<ReturnType<typeof openPglite>>["db"]; close: () => Promise<void>; cookie: string };
beforeAll(async () => {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  server = { built, db, close, cookie: `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}` };
});
afterAll(async () => {
  await server.built.app.close();
  await server.close();
});

describe("ticket detail: checksParentMerged", () => {
  it("is true for a check ticket whose parent merged, false when the parent has no merge or was cancelled", async () => {
    const { built, cookie } = server;
    const post = (url: string, payload: object) => built.app.inject({ method: "POST", url, headers: { cookie }, payload });
    const co = (await post("/api/companies", { name: "Detail Co" })).json() as { company: { id: string } };
    const project = (await post(`/api/companies/${co.company.id}/projects`, { name: "App" })).json() as { id: string };
    const db = server.db;
    const base = { companyId: co.company.id, projectId: project.id, systemState: "blocked" as const };
    const [merged] = await db.insert(tickets).values({ ...base, title: "Build", mergeCommit: "a".repeat(40) }).returning();
    const [unmerged] = await db.insert(tickets).values({ ...base, title: "Unmerged build" }).returning();
    const [cancelled] = await db.insert(tickets).values({ ...base, title: "Cancelled build", systemState: "done", outcome: "cancelled", mergeCommit: "b".repeat(40) }).returning();
    const mk = async (parent: string) => (await db.insert(tickets).values({ ...base, title: "Watch", noCode: true, checksTicketId: parent, checksCriterion: 2 }).returning())[0]!;
    const get = async (id: string) => ((await built.app.inject({ method: "GET", url: `/api/tickets/${id}`, headers: { cookie } })).json() as { checksParentMerged: boolean }).checksParentMerged;
    expect(await get((await mk(merged!.id)).id)).toBe(true);
    expect(await get((await mk(unmerged!.id)).id)).toBe(false);
    expect(await get((await mk(cancelled!.id)).id)).toBe(false);
    expect(await get(merged!.id)).toBe(false);
  });
});
