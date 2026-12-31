// BOS-3111 (DR-080 C): one subscription row per ticket and event; one fired event wakes every subscribed ticket once.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { eventSubscriptions, tickets } from "../src/db/schema.js";
import { backfillEventSubscriptions, dryRunEventWatches, subscribeTicket } from "../src/services/event-subscriptions.js";
import { askUnnamedWatches, wakeWatchers } from "../src/services/watch-triggers.js";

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
    for (const id of [ended, live]) {
      await c.db.update(tickets).set({ watchTrigger: "server_update" }).where(eq(tickets.id, id));
      await subscribeTicket(c.db, id, "the next real update", "server_update");
    }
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
    await c.db.update(tickets).set({ watchTrigger: "server_update" }).where(eq(tickets.id, next));
    await c.db.update(tickets).set({ watchTrigger: "runner_update" }).where(eq(tickets.id, runner));
    const dry = await dryRunEventWatches(c.db);
    expect(dry.mapped.map((m) => [m.ticketId, m.trigger]).sort()).toEqual([[next, "server_update"], [runner, "runner_update"]].sort());
    expect(dry.unmapped.map((u) => u.ticketId).sort()).toEqual([release, plain].sort());
    expect(dry.unmapped.find((u) => u.ticketId === release)!.why).toMatch(/only a named watch_trigger wakes/);
    expect(dry.unmapped.find((u) => u.ticketId === plain)!.why).toMatch(/names no watch_trigger/);
    expect(await c.db.select().from(eventSubscriptions)).toHaveLength(0);
    expect(await backfillEventSubscriptions(c.db)).toBe(2);
    expect(await backfillEventSubscriptions(c.db)).toBe(0);
    expect(await c.db.select().from(eventSubscriptions)).toHaveLength(2);
  });

  // BOS-3707: BOS-1225 waits on a real update of the image-install updater on x86 and arm64, named only in words. It was
  // woken by every server update and every runner update (25 to 34 times in a week). Words never wake a watch now.
  it("a watch that names an update only in words is woken by neither a server update nor a runner update", async () => {
    ctx = await setup();
    const c = ctx;
    const words = [
      await c.watcher("Updater", "Criterion 7: a real update on x86 and arm64"),
      await c.watcher("Next", "the next real update"),
      await c.watcher("Wrap", "the next real server update where the owner presses Ask agents to wrap up"),
      await c.watcher("Runner words", "the next runner update"),
    ];
    // The rows the words once gave (before BOS-3707) wake no one either, and the boot move drops them.
    for (const id of words) await c.db.insert(eventSubscriptions).values({ eventKey: "next update", ticketId: id, watchingFor: "the next real update" });
    const named = await c.watcher("Named", "an apply of the build");
    await c.db.update(tickets).set({ watchTrigger: "server_update" }).where(eq(tickets.id, named));
    const woken: string[] = [];
    const notify = async (_a: string, i: { ticketId: string }) => (woken.push(i.ticketId), { status: "queued" });
    expect(await wakeWatchers(c.db, notify, "server_update", "server update to abcd1234 ended")).toBe(1);
    expect(await wakeWatchers(c.db, notify, "runner_update", "runner update to abcd1234 ended")).toBe(0);
    expect(woken).toEqual([named]);
    await backfillEventSubscriptions(c.db);
    expect((await c.db.select().from(eventSubscriptions)).map((r) => [r.eventKey, r.ticketId])).toEqual([["server_update", named]]);
  });

  it("asks each watch that names neither a trigger nor an outside reason once, and clears its daily re-read", async () => {
    ctx = await setup();
    const c = ctx;
    const unnamed = await c.watcher("Unnamed", "a week of real use");
    const named = await c.watcher("Named", "an apply of the build");
    const outside = await c.watcher("Outside", "the owner's own panel");
    const bare = await c.watcher("Bare", "x");
    await c.db.update(tickets).set({ watchTrigger: "server_update" }).where(eq(tickets.id, named));
    await c.db.update(tickets).set({ watchOutside: "a panel only the owner can open" }).where(eq(tickets.id, outside));
    // A ticket Boss Man moved to Watching on its own has no watching_for and is not asked.
    await c.db.update(tickets).set({ watchingFor: null }).where(eq(tickets.id, bare));
    const monitorAt = new Date(Date.now() + 3_600_000);
    await c.db.update(tickets).set({ monitorAt, monitorNote: "Daily re-read of your watch: a week of real use", monitorAttempts: 3 }).where(eq(tickets.id, unnamed));
    const asked: { ticketId: string; reason: string; note: string }[] = [];
    const notify = async (_a: string, i: { ticketId: string; reason: string; note: string }) => (asked.push(i), { status: "queued" });
    expect(await askUnnamedWatches(c.db, notify)).toBe(1);
    expect(asked.map((a) => [a.ticketId, a.reason])).toEqual([[unnamed, "watch trigger"]]);
    expect(asked[0]!.note).toContain("names no event Boss Man can match and no outside reason");
    expect(asked[0]!.note).toContain("a week of real use");
    expect(asked[0]!.note).toContain("Leave watch_until out to keep the end date");
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, unnamed));
    expect(row!.watchAskedAt).not.toBeNull();
    expect(row!.monitorAt).toBeNull();
    // Once only: a second pass, and a restart, ask no one again.
    expect(await askUnnamedWatches(c.db, notify)).toBe(0);
    expect(asked).toHaveLength(1);
    // A dropped wake is not marked, so the next pass tries again.
    const late = await c.watcher("Late", "something");
    expect(await askUnnamedWatches(c.db, async () => ({ status: "dropped" }))).toBe(0);
    expect(await askUnnamedWatches(c.db, notify)).toBe(1);
    expect(asked.at(-1)!.ticketId).toBe(late);
  });
});
