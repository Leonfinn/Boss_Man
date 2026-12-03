// BOS-3111 (DR-080 C): one subscription row per ticket and event; one fired event wakes every subscribed ticket once.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { eventSubscriptions, tickets } from "../src/db/schema.js";
import { backfillEventSubscriptions, dryRunEventWatches, subscribeTicket } from "../src/services/event-subscriptions.js";
import { wakeWatchers } from "../src/services/watch-triggers.js";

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
  const req = (method: "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  /** A merged, blocked ("Merged, watching") ticket with the given watch words and no trigger. */
  const watcher = async (title: string, watchingFor: string) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: worker.id })).json() as { id: string };
    await db.update(tickets).set({ systemState: "watching", mergeCommit: "a".repeat(40), watchingFor }).where(eq(tickets.id, t.id));
    return t.id;
  };
  return { ...built, db, close, worker, watcher };
}

describe("one event wakes every subscribed ticket (BOS-3111)", () => {
  it("3 subscribed tickets, one event: exactly 3 wakes, each with the event's detail, nothing polled", async () => {
    ctx = await setup();
    const c = ctx;
    // Words that the old update-words fallback does not match, so only the subscription can find them.
    const ids = [await c.watcher("A", "an apply of the build"), await c.watcher("B", "one apply on the host"), await c.watcher("C", "the build applying")];
    for (const id of ids) await subscribeTicket(c.db, id, null, "server_update");
    const woken: { ticketId: string; note: string }[] = [];
    const notify = async (_a: string, i: { ticketId: string; reason: string; note: string }) => (woken.push({ ticketId: i.ticketId, note: i.note }), { status: "queued" });
    expect(await wakeWatchers(c.db, notify, "server_update", "server update to abcd1234 ended ok at 10:15 UTC")).toBe(3);
    expect(woken.map((w) => w.ticketId).sort()).toEqual([...ids].sort());
    for (const w of woken) expect(w.note).toContain("abcd1234 ended ok at 10:15 UTC");
    const rows = await c.db.select().from(eventSubscriptions);
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.lastDetail).toContain("abcd1234");
    // A different event wakes none of them.
    woken.length = 0;
    expect(await wakeWatchers(c.db, notify, "runner_update", "runner update")).toBe(0);
  });

  it("a watch that ended (ticket done) leaves no subscription, and the status view carries the dry run", async () => {
    ctx = await setup();
    const c = ctx;
    const ended = await c.watcher("E", "the next real update");
    const live = await c.watcher("F", "the next real update");
    await subscribeTicket(c.db, ended, "the next real update", null);
    await subscribeTicket(c.db, live, "the next real update", null);
    const [co] = await c.db.select({ id: tickets.companyId }).from(tickets).where(eq(tickets.id, live));
    const view = await c.serverStatus.status(co!.id);
    expect(view.eventWatches?.mapped.map((m) => m.ticketId).sort()).toEqual([ended, live].sort());
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, ended));
    const notify = async () => ({ status: "queued" });
    expect(await wakeWatchers(c.db, notify, "server_update", "update ended")).toBe(1);
    expect((await c.db.select().from(eventSubscriptions)).map((r) => r.ticketId)).toEqual([live]);
  });

  it("a ticket with both the trigger column and a subscription is woken once", async () => {
    ctx = await setup();
    const id = await ctx.watcher("D", "an apply of the build");
    await ctx.db.update(tickets).set({ watchTrigger: "server_update" }).where(eq(tickets.id, id));
    await subscribeTicket(ctx.db, id, null, "server_update");
    let n = 0;
    expect(await wakeWatchers(ctx.db, async () => (n++, { status: "queued" }), "server_update", "x")).toBe(1);
    expect(n).toBe(1);
  });

  it("the dry run lists mapped and unmapped watches without writing; the backfill then subscribes only the mapped ones", async () => {
    ctx = await setup();
    const c = ctx;
    const next = await c.watcher("Next update", "the next real update");
    const runner = await c.watcher("Runner", "the next real runner update");
    const release = await c.watcher("Release", "the next release");
    const plain = await c.watcher("Plain", "a week of real use");
    const dry = await dryRunEventWatches(c.db);
    expect(dry.mapped.map((m) => [m.ticketId, m.trigger]).sort()).toEqual([[next, "server_update"], [runner, "runner_update"]].sort());
    expect(dry.unmapped.map((u) => u.ticketId).sort()).toEqual([release, plain].sort());
    expect(dry.unmapped.find((u) => u.ticketId === release)!.why).toMatch(/no firing point/);
    expect(await c.db.select().from(eventSubscriptions)).toHaveLength(0);
    expect(await backfillEventSubscriptions(c.db)).toBe(2);
    expect(await backfillEventSubscriptions(c.db)).toBe(0);
    expect(await c.db.select().from(eventSubscriptions)).toHaveLength(2);
  });
});
