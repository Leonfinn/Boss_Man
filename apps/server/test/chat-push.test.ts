// BOS-3866: a message in the owner chat that wasn't asked for (a finished-ticket report, a relay, Boss Man's
// own line, a correction) reaches the owner's phone through ntfy. Messages within two minutes batch into one
// push, quiet hours hold them, and a push that fails or isn't set up never stops the chat message being posted.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, notifications, ownerChatMessages, runs, wakes } from "../src/db/schema.js";
import { CHAT_PUSH_MAX_TRIES, chatPushService } from "../src/services/chat-push.js";
import { chatService } from "../src/services/chat.js";
import { signedInOwner } from "./helpers/owner-session.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

type Pushed = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

// A window no test time falls in, so the server's own time zone can't change a result.
const SETTINGS = { quietHours: { start: "22:00", end: "23:00", timeZone: "UTC" }, agentHourlyCap: 20, ntfy: { url: "https://ntfy.example.ts.net", topic: "bossman", token: "tk_secret_value_123" }, phonePush: "urgent", publicUrl: "https://bossman.example.ts.net/" };
const QUIET = { start: "00:00", end: "08:00", timeZone: "UTC" };

async function setup() {
  const { db, close } = await openPglite();
  let clock = new Date("2026-10-17T12:00:00Z");
  let status = 200;
  const pushed: Pushed[] = [];
  const fakeFetch = (async (input: URL | string, init?: RequestInit) => {
    if (init?.method === "PUT" && String(input).endsWith("/clear")) return new Response("{}", { status: 200 });
    pushed.push({ url: String(input), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body: JSON.parse(String(init?.body)) });
    return new Response("{}", { status });
  }) as typeof fetch;
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, now: () => clock, fetch: fakeFetch, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string; name: string } };
  const [ceoRow] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, ceo.id));
  const message = (fields: Partial<typeof ownerChatMessages.$inferInsert> & { text: string }) =>
    db.insert(ownerChatMessages).values({ companyId: company.id, agentId: ceo.id, role: "assistant", createdAt: clock, ...fields }).returning().then((r) => r[0]!);
  const setClock = (d: Date) => (clock = d);
  const setPushStatus = (s: number) => (status = s);
  return { ...built, db, req, company, ceo, ceoName: ceoRow!.name, pushed, message, setClock, setPushStatus };
}

describe("owner chat pushes (BOS-3866)", () => {
  it("pushes an unprompted message once, with a short title and its first line, linking to the chat", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    await c.message({ text: "Boss Man: the beta is ready.\n\nOpen it from the board." });

    // Nothing goes out inside the two-minute batch window.
    c.setClock(new Date("2026-10-17T12:01:00Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0 });
    expect(c.pushed).toHaveLength(0);

    // Two minutes after the message, one normal-priority push with the first line.
    c.setClock(new Date("2026-10-17T12:02:30Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed).toHaveLength(1);
    expect(c.pushed[0]!.body).toMatchObject({ title: `New message from ${c.ceoName}`, message: "Boss Man: the beta is ready.", priority: 3, click: `https://bossman.example.ts.net/#/chat/${c.company.id}/${c.ceo.id}` });
    // A second sweep doesn't push it again.
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0 });
    expect(c.pushed).toHaveLength(1);
  });

  it("sends no push for a reply to an owner message in the same chat run", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    const [run] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, purpose: "chat" }).returning();
    await c.message({ role: "owner", text: "What changed?", runId: run!.id });
    await c.message({ text: "Only the login page.", runId: run!.id });
    c.setClock(new Date("2026-10-17T12:05:00Z"));

    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, skipped: 1 });
    expect(c.pushed).toHaveLength(0);
  });

  it("pushes what a run posts when no owner message started it, such as a ticket report", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    const [run] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, purpose: "chat" }).returning();
    await c.message({ text: "BOS-7 is finished: the export button works.", runId: run!.id });
    c.setClock(new Date("2026-10-17T12:03:00Z"));

    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, skipped: 0 });
    expect(c.pushed[0]!.body.message).toBe("BOS-7 is finished: the export button works.");
  });

  it("still pushes what a run said before the owner's message was passed into it", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    const [run] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, purpose: "chat" }).returning();
    await c.message({ text: "BOS-7 is finished: the export button works.", runId: run!.id });
    await c.message({ role: "owner", text: "And BOS-8?", runId: run!.id, createdAt: new Date("2026-10-17T12:00:30Z") });
    await c.message({ text: "BOS-8 is still in review.", runId: run!.id, createdAt: new Date("2026-10-17T12:00:50Z") });
    c.setClock(new Date("2026-10-17T12:03:00Z"));

    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1, skipped: 1 });
    expect(c.pushed.map((p) => p.body.message)).toEqual(["BOS-7 is finished: the export button works."]);
  });

  it("sends no push for the failure line of a run whose passed-in message is handed back and asked again", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    const [run] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.ceo.id, purpose: "chat", startedAt: new Date("2026-10-17T11:59:00Z") }).returning();
    await c.message({ text: "BOS-7 is finished: the export button works.", runId: run!.id });
    await c.message({ role: "owner", text: "And BOS-8?", runId: run!.id, createdAt: new Date("2026-10-17T12:00:30Z") });
    const chat = chatService(c.db, { notify: async () => {}, workspaceRoot: "/ws" });
    await chat.onRunEnded(run!.id, "the model stopped answering");
    // The failure line is stamped by the database's real clock; move it onto the test's.
    await c.db.update(ownerChatMessages).set({ createdAt: new Date("2026-10-17T12:00:40Z") }).where(eq(ownerChatMessages.role, "system"));
    c.setClock(new Date("2026-10-17T12:03:00Z"));

    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed.map((p) => p.body.message)).toEqual(["BOS-7 is finished: the export button works."]);
  });

  it("still pushes what a run said before a passed-in message when a restart cuts that run off", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    const chatRun = { companyId: c.company.id, agentId: c.ceo.id, purpose: "chat" } as const;
    const [cut] = await c.db.insert(runs).values({ ...chatRun, outcome: "interrupted" }).returning();
    await c.message({ text: "BOS-7 is finished: the export button works.", runId: cut!.id });
    await c.message({ role: "owner", text: "And BOS-8?", runId: cut!.id, createdAt: new Date("2026-10-17T12:00:30Z") });
    await c.message({ text: "BOS-8 is still in review.", runId: cut!.id, createdAt: new Date("2026-10-17T12:00:50Z") });
    const [next] = await c.db.insert(runs).values(chatRun).returning();
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: "chat", runId: next!.id, causedByRunId: cut!.id });
    await chatService(c.db, { notify: async () => {}, workspaceRoot: "/ws" }).claim(c.company.id, c.ceo.id, next!.id);
    c.setClock(new Date("2026-10-17T12:03:00Z"));

    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed.map((p) => p.body.message)).toEqual(["BOS-7 is finished: the export button works."]);
  });

  it("doesn't use up the agent's hourly cap with chat notices, so its next page stays a page", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, ntfy: null, agentHourlyCap: 1 });
    await c.message({ text: "Boss Man: a ticket finished." });
    c.setClock(new Date("2026-10-17T12:03:00Z"));
    await c.chatPush.sweep();

    const page = await c.notes.notify({ companyId: c.company.id, agentId: c.ceo.id, level: "page", title: "The disk is nearly full", link: "#/notifications" });
    expect(page).toMatchObject({ level: "page", demotedBy: null });
  });

  it("holds pushes from 00:00 to 08:00 when the owner set no quiet hours of their own", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, quietHours: null });
    let clock = new Date("2026-10-17T07:59:00Z");
    const chatPush = chatPushService(c.db, { notes: c.notes, quietHours: async () => null, timeZone: "UTC", now: () => clock });
    await c.message({ text: "Boss Man: the nightly report is ready.", createdAt: new Date("2026-10-17T01:00:00Z") });

    expect(await chatPush.sweep()).toMatchObject({ pushed: 0, held: 1 });
    clock = new Date("2026-10-17T08:00:10Z");
    expect(await chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed).toHaveLength(1);
  });

  it("batches unprompted messages within two minutes into one push", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    await c.message({ text: "Boss Man: BOS-1 merged.", createdAt: new Date("2026-10-17T12:00:00Z") });
    await c.message({ text: "Boss Man: BOS-2 merged too.", createdAt: new Date("2026-10-17T12:01:30Z") });

    c.setClock(new Date("2026-10-17T12:02:30Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed).toHaveLength(1);
    expect(c.pushed[0]!.body.title).toBe(`2 new messages from ${c.ceoName}`);
    expect(c.pushed[0]!.body.message).toBe("Boss Man: BOS-2 merged too.");
  });

  it("holds pushes through quiet hours and sends them once 08:00 passes", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, quietHours: QUIET });
    await c.message({ text: "Boss Man: the nightly report is ready.", createdAt: new Date("2026-10-17T01:00:00Z") });

    c.setClock(new Date("2026-10-17T01:05:00Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0 });
    expect(c.pushed).toHaveLength(0);

    c.setClock(new Date("2026-10-17T08:00:10Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed).toHaveLength(1);
    expect(c.pushed[0]!.body.title).toBe(`New message from ${c.ceoName}`);
  });

  it("lets through quiet hours only a message that opens by saying it is urgent", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, quietHours: QUIET });
    c.setClock(new Date("2026-10-17T03:00:00Z"));
    await c.message({ text: "Nothing urgent: BOS-3 merged overnight." });
    await c.message({ text: "Boss Man: the fix is in, so this is no longer urgent." });
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, held: 2 });
    expect(c.pushed).toHaveLength(0);

    await c.message({ text: "**Urgent:** the server's disk is nearly full." });
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed).toHaveLength(1);
    expect(c.pushed[0]!.body.message).toBe("**Urgent:** the server's disk is nearly full.");
  });

  it("falls back to the existing browser notification when ntfy isn't set up", async () => {
    const c = await setup();
    // No ntfy in the saved settings.
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, ntfy: null });
    await c.message({ text: "Boss Man: a ticket finished." });
    c.setClock(new Date("2026-10-17T12:03:00Z"));

    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed).toHaveLength(0);
    const feed = await c.db.select().from(notifications).where(eq(notifications.link, `#/chat/${c.company.id}/${c.ceo.id}`));
    expect(feed).toEqual([expect.objectContaining({ level: "flag", title: `New message from ${c.ceoName}` })]);
  });

  it("tries a refused push again after a pause, and leaves the chat message as it was", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    c.setPushStatus(500);
    const posted = await c.message({ text: "Boss Man: the answer is in." });

    c.setClock(new Date("2026-10-17T12:03:00Z"));
    await expect(c.chatPush.sweep()).resolves.toMatchObject({ pushed: 0, held: 1 });
    expect(c.pushed).toHaveLength(1);
    const [row] = await c.db.select().from(ownerChatMessages).where(eq(ownerChatMessages.id, posted.id));
    expect(row).toMatchObject({ text: "Boss Man: the answer is in.", pushHandledAt: null });

    // Ten seconds on, ntfy is not asked again.
    c.setPushStatus(200);
    c.setClock(new Date("2026-10-17T12:03:10Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, held: 1 });
    expect(c.pushed).toHaveLength(1);

    c.setClock(new Date("2026-10-17T12:04:00Z"));
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed).toHaveLength(2);
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0, held: 0 });
    expect(c.pushed).toHaveLength(2);
  });

  it("lets a newly urgent message cut a retry pause short", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    c.setPushStatus(500);
    await c.message({ text: "Boss Man: BOS-1 merged." });
    c.setClock(new Date("2026-10-17T12:03:00Z"));
    await c.chatPush.sweep();

    c.setPushStatus(200);
    c.setClock(new Date("2026-10-17T12:03:10Z"));
    await c.message({ text: "Urgent: the disk is nearly full." });
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 1 });
    expect(c.pushed.at(-1)!.body.message).toBe("Urgent: the disk is nearly full.");
  });

  it("stops after about a day of failed tries and flags the message in the feed instead", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", { ...SETTINGS, quietHours: null });
    c.setPushStatus(500);
    let clock = new Date("2026-10-17T12:03:00Z");
    const chatPush = chatPushService(c.db, { notes: c.notes, quietHours: async () => SETTINGS.quietHours, timeZone: "UTC", now: () => clock });
    await c.message({ text: "Boss Man: the answer is in." });

    // One try an hour is never sooner than the longest pause; the 23:00 quiet hour skips one.
    for (let hour = 0; hour <= CHAT_PUSH_MAX_TRIES; hour++) {
      await chatPush.sweep();
      clock = new Date(clock.getTime() + 60 * 60_000);
    }
    expect(c.pushed.filter((p) => p.body.title === `New message from ${c.ceoName}`).length).toBeGreaterThanOrEqual(CHAT_PUSH_MAX_TRIES);
    const feed = await c.db.select().from(notifications).where(eq(notifications.link, `#/chat/${c.company.id}/${c.ceo.id}`));
    expect(feed).toHaveLength(1);
    expect(await chatPush.sweep()).toMatchObject({ pushed: 0, held: 0 });
  });

  it("names the agent as it is now, not as it was at the first push", async () => {
    const c = await setup();
    await c.req("PUT", "/api/notification-settings", SETTINGS);
    await c.message({ text: "Boss Man: BOS-1 merged." });
    c.setClock(new Date("2026-10-17T12:03:00Z"));
    await c.chatPush.sweep();

    await c.db.update(agents).set({ name: "Renamed" }).where(eq(agents.id, c.ceo.id));
    await c.message({ text: "Boss Man: BOS-2 merged." });
    c.setClock(new Date("2026-10-17T12:06:00Z"));
    await c.chatPush.sweep();
    expect(c.pushed.map((p) => p.body.title)).toEqual([`New message from ${c.ceoName}`, "New message from Renamed"]);
  });
});
