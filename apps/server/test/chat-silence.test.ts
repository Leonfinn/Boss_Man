// BOS-3659: an owner chat message nobody answers for 180 s gets a Boss Man line saying why, again every 5 minutes at most,
// and a chat run that was cut off before it replied is started again. Each case seeds the rows a live server records
// (a chat run with purpose "chat", an owner message with no run, a deferred wake with its status reason).
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, notifications, ownerChatMessages, runs, wakes } from "../src/db/schema.js";
import { CHAT_REASON, CHAT_RETRY_GIVE_UP_MS, chatService, NO_REPLY_NOTE, RUNNER_OFFLINE, SILENCE_MARK } from "../src/services/chat.js";
import { chatSilenceService, MAX_RESTARTS, RESTARTED_WORDS } from "../src/services/chat-silence.js";
import { HELD_CHAT } from "../src/services/fair-share.js";
import { HOLDING } from "../src/services/pa.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

// Worked out from the clock at run time (a fixed date goes stale), on a whole minute so the "HH:MM UTC" words below are exact.
const T0 = new Date(Math.floor(Date.now() / 60_000) * 60_000);
const at = (secs: number) => new Date(T0.getTime() + secs * 1000);
/** How the line words a time: the same "HH:MM UTC" the service prints, worked out from the same instant. */
const hm = (secs: number) => `${at(secs).toISOString().slice(11, 16)} UTC`;

async function setup() {
  let clock = T0;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string; name: string } };
  const other = (await req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const pa = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Pip" })).json() as { id: string };
  await db.update(agents).set({ duty: "assistant" }).where(eq(agents.id, pa.id));
  const notified: Array<{ agentId: string; reason: string; note?: string }> = [];
  const silence = chatSilenceService(db, { notify: async (agentId, i) => void notified.push({ agentId, reason: i.reason, note: i.note }), now: () => clock });
  const owner = (companyId: string, agentId: string, secs: number, extra: { runId?: string } = {}) => db.insert(ownerChatMessages).values({ companyId, agentId, role: "owner", text: "Where are we on the update?", createdAt: at(secs), ...extra }).returning().then((r) => r[0]!);
  const chatRun = (companyId: string, agentId: string, startSecs: number, extra: Partial<typeof runs.$inferInsert> = {}) => db.insert(runs).values({ companyId, agentId, purpose: "chat", startedAt: at(startSecs), ...extra }).returning().then((r) => r[0]!);
  const lines = async (companyId: string, agentId: string) =>
    (await db.select().from(ownerChatMessages).where(and(eq(ownerChatMessages.companyId, companyId), eq(ownerChatMessages.agentId, agentId), eq(ownerChatMessages.role, "system")))).filter((m) => m.text.startsWith(SILENCE_MARK)).map((m) => m.text);
  const setClock = (secs: number) => (clock = at(secs));
  const reply = (companyId: string, agentId: string, secs: number, runId: string | null, text = "On it.") => db.insert(ownerChatMessages).values({ companyId, agentId, role: "assistant", text, runId, createdAt: at(secs) });
  return { ...built, db, req, company, ceo, other, pa, notified, silence, owner, chatRun, reply, lines, setClock };
}

/** The agent is answering one message when the owner sends another: the run that posts that reply never had the second. */
async function sentMidRun(c: Awaited<ReturnType<typeof setup>>) {
  const run = await c.chatRun(c.company.id, c.ceo.id, 1, { endedAt: at(60), outcome: "end_turn" });
  await c.owner(c.company.id, c.ceo.id, 0, { runId: run.id });
  await c.owner(c.company.id, c.ceo.id, 30);
  await c.reply(c.company.id, c.ceo.id, 60, run.id);
}

describe("owner chat silence line (BOS-3659)", () => {
  it("names the chat run the message waits behind once 180 s have passed, and not before", async () => {
    const c = await setup();
    // The CEO's other chat run started 4 minutes before the message and has been working since.
    const busy = await c.chatRun(c.company.id, c.ceo.id, -240, { lastEventAt: at(-20) });
    await c.owner(c.company.id, c.ceo.id, 0);

    await c.silence.sweep(at(170));
    expect(await c.lines(c.company.id, c.ceo.id)).toEqual([]);

    await c.silence.sweep(at(185));
    const [line] = await c.lines(c.company.id, c.ceo.id);
    expect(line).toContain(`Your message from ${hm(0)} has waited 3 min`);
    expect(line).toContain(`started at ${hm(-240)}`);
    expect(line).toContain("it waits for that run, which is busy");
    expect(line).toContain("last reported");
    expect(c.notified).toEqual([]);
    expect(busy.id).toBeTruthy();
  });

  it("says what the busy run is doing from its live trace", async () => {
    const c = await setup();
    const run = await c.chatRun(c.company.id, c.ceo.id, -30, { lastEventAt: at(-1) });
    await c.owner(c.company.id, c.ceo.id, 0);
    const trace = { live: (id: string) => (id === run.id ? { secs: 30, steps: [{ kind: "look" as const, summary: "Looked up BOS-3379" }] } : null) } as never;
    const silence = chatSilenceService(c.db, { notify: async () => {}, trace, now: () => at(200) });
    await silence.sweep(at(200));
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain('its latest step is "Looked up BOS-3379"');
  });

  it("repeats every 5 minutes with the reason as it is now, never more than one line in 5 minutes", async () => {
    const c = await setup();
    await c.chatRun(c.company.id, c.ceo.id, -240, { lastEventAt: at(-20) });
    await c.owner(c.company.id, c.ceo.id, 0);
    for (let s = 185; s <= 185 + 280; s += 20) await c.silence.sweep(at(s));
    expect(await c.lines(c.company.id, c.ceo.id)).toHaveLength(1);
    await c.silence.sweep(at(185 + 300));
    expect(await c.lines(c.company.id, c.ceo.id)).toHaveLength(2);
    // The next pass 40 s later adds nothing, and the one after 5 minutes adds the third.
    await c.silence.sweep(at(185 + 340));
    expect(await c.lines(c.company.id, c.ceo.id)).toHaveLength(2);
    await c.silence.sweep(at(185 + 600));
    expect(await c.lines(c.company.id, c.ceo.id)).toHaveLength(3);
  });

  it("says nothing for a message its run answered, or a later run did, and nothing in another company's chat", async () => {
    const c = await setup();
    const run = await c.chatRun(c.company.id, c.ceo.id, 5, { endedAt: at(110), outcome: "end_turn" });
    await c.owner(c.company.id, c.ceo.id, 0, { runId: run.id });
    await c.reply(c.company.id, c.ceo.id, 100, run.id);
    // A run that failed keeps its claim; the reply of a later run, which had the message in its prompt, answers it.
    const failed = await c.chatRun(c.company.id, c.ceo.id, 115, { endedAt: at(120), outcome: "lost: runner restarted" });
    await c.owner(c.company.id, c.ceo.id, 112, { runId: failed.id });
    const retry = await c.chatRun(c.company.id, c.ceo.id, 130, { endedAt: at(150), outcome: "end_turn" });
    await c.reply(c.company.id, c.ceo.id, 140, retry.id);
    await c.silence.sweep(at(400));
    expect(await c.lines(c.company.id, c.ceo.id)).toEqual([]);
    // Another company's unanswered message gets its own line in its own chat only.
    await c.owner(c.other.company.id, c.other.ceo.id, 0);
    await c.silence.sweep(at(400));
    expect(await c.lines(c.company.id, c.ceo.id)).toEqual([]);
    expect(await c.lines(c.other.company.id, c.other.ceo.id)).toHaveLength(1);
  });

  it("starts a chat run that was cancelled before it replied, within the same pass, and says it did and why", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    // The never-began cut-off: the server ended the run and the runner then reported it cancelled.
    await c.chatRun(c.company.id, c.ceo.id, 1, { endedAt: at(13), outcome: "cancelled" });
    await c.silence.sweep(at(75));
    expect(c.notified).toMatchObject([{ agentId: c.ceo.id, reason: CHAT_REASON }]);
    const [line] = await c.lines(c.company.id, c.ceo.id);
    expect(line).toContain(`ended at ${hm(13)} before it replied (it was cancelled`);
    expect(line).toContain(`${RESTARTED_WORDS} just now`);
  });

  it("says a run that never began was cut off for that, in words", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, -183);
    await c.chatRun(c.company.id, c.ceo.id, -183, { endedAt: at(0), outcome: "lost: never started" });
    await c.silence.sweep(at(190));
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain("the runner never confirmed it had started, within 3 minutes");
    expect(c.notified).toHaveLength(1);
  });

  it("stops after 3 restarts with a line that says so", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    await c.chatRun(c.company.id, c.ceo.id, 1, { endedAt: at(13), outcome: "cancelled" });
    for (let i = 0; i < MAX_RESTARTS; i++) await c.silence.sweep(at(75 + i * 300));
    expect(c.notified).toHaveLength(MAX_RESTARTS);
    await c.silence.sweep(at(75 + MAX_RESTARTS * 300));
    expect(c.notified).toHaveLength(MAX_RESTARTS);
    const all = await c.lines(c.company.id, c.ceo.id);
    expect(all).toHaveLength(MAX_RESTARTS + 1);
    expect(all.at(-1)).toContain(`I started it ${MAX_RESTARTS} times and it did not answer, so I have stopped`);
  });

  it("does not start again a run someone stopped by hand, or one the model ended silent (BOS-1734)", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    await c.chatRun(c.company.id, c.ceo.id, 1, { endedAt: at(10), outcome: "cancelled", cancelRequestedAt: at(9) });
    await c.silence.sweep(at(200));
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain(`was stopped by hand at ${hm(10)}, so I did not start it again`);
    expect(c.notified).toEqual([]);

    await c.owner(c.company.id, c.pa.id, 0);
    await c.chatRun(c.company.id, c.pa.id, 1, { endedAt: at(10), outcome: "end_turn" });
    await c.silence.sweep(at(200));
    expect((await c.lines(c.company.id, c.pa.id))[0]).toContain(`ended at ${hm(10)} without a reply (it ended its turn without writing one; stop reason "end_turn")`);
    expect(c.notified).toEqual([]);
  });

  it("does not start a run again once chat.ts has stopped trying to start it (BOS-4404 give-up)", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    const wait = CHAT_RETRY_GIVE_UP_MS / 1000;
    // The runner never started the last try; the message has now waited past the 6 hours chat.ts tries for.
    await c.chatRun(c.company.id, c.ceo.id, wait - 200, { endedAt: at(wait - 20), outcome: "lost: never started" });
    await c.silence.sweep(at(wait));
    expect(c.notified).toEqual([]);
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain("Boss Man has stopped trying to start it");
  });

  it("still starts a run that never started when it is inside chat.ts' 6 hours (its chain was broken, e.g. by a restart)", async () => {
    const d = await setup();
    const wait = CHAT_RETRY_GIVE_UP_MS / 1000;
    await d.owner(d.company.id, d.ceo.id, 0);
    await d.chatRun(d.company.id, d.ceo.id, wait - 400, { endedAt: at(wait - 220), outcome: "lost: never started" });
    await d.silence.sweep(at(wait - 200));
    expect(d.notified).toHaveLength(1);
  });

  it("does not start a third run after a second silent end (BOS-1734), and its own restart is that second try", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    // The run chat.ts asked for after the first silent end: its wake carries NO_REPLY_NOTE, and it was cut off too.
    const second = await c.chatRun(c.company.id, c.ceo.id, 1, { endedAt: at(10), outcome: "cancelled" });
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: CHAT_REASON, status: "launched", runId: second.id, note: NO_REPLY_NOTE });
    await c.silence.sweep(at(200));
    expect(c.notified).toEqual([]);
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain("it was already a second try, so I did not start it again");

  });

  it("starts a cut-off run that has no retry behind it once, with NO_REPLY_NOTE so chat.ts does not ask a third time", async () => {
    const d = await setup();
    await d.owner(d.company.id, d.ceo.id, 0);
    await d.chatRun(d.company.id, d.ceo.id, 1, { endedAt: at(10), outcome: "cancelled" });
    await d.silence.sweep(at(200));
    expect(d.notified).toHaveLength(1);
    expect(d.notified[0]!.note).toContain(NO_REPLY_NOTE);
  });

  it("says plainly when it cannot tell, and starts a run", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    await c.silence.sweep(at(200));
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain("I can't tell why from the record");
    expect(c.notified).toHaveLength(1);
  });

  it("names a held wake's reason and time, a runner restart and the agent already chatting", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: CHAT_REASON, status: "deferred", statusReason: "the Claude Max 2 plan's 5-hour limit is used up", notBefore: at(3600) });
    await c.silence.sweep(at(200));
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain(`held: the Claude Max 2 plan's 5-hour limit is used up, until ${hm(3600)}`);
    expect(c.notified).toEqual([]);

    await c.db.update(wakes).set({ status: "queued", statusReason: RUNNER_OFFLINE, notBefore: null }).where(eq(wakes.agentId, c.ceo.id));
    await c.silence.sweep(at(200 + 300));
    expect((await c.lines(c.company.id, c.ceo.id))[1]).toContain("the runner is offline, in a restart or an update swap");

    await c.db.update(wakes).set({ statusReason: HELD_CHAT }).where(eq(wakes.agentId, c.ceo.id));
    await c.silence.sweep(at(200 + 600));
    expect((await c.lines(c.company.id, c.ceo.id))[2]).toContain("is already on another chat message; yours is next");
  });

  it("works for the PA's own chat, and leaves a message the PA passed on to the CEO alone", async () => {
    const c = await setup();
    await c.chatRun(c.company.id, c.pa.id, -50, { lastEventAt: at(-5) });
    await c.owner(c.company.id, c.pa.id, 0);
    await c.db.insert(ownerChatMessages).values({ companyId: c.company.id, agentId: c.ceo.id, role: "owner", text: "Your PA is passing this on from the owner.\nThe owner asked: why", createdAt: at(0) });
    await c.silence.sweep(at(200));
    expect((await c.lines(c.company.id, c.pa.id))[0]).toContain(`Pip's chat run started at ${hm(-50)}`);
    expect(await c.lines(c.company.id, c.ceo.id)).toEqual([]);
  });

  it("says why for a message sent mid-run once the earlier one's reply has posted", async () => {
    const c = await setup();
    await sentMidRun(c);
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: CHAT_REASON, status: "deferred", statusReason: "the Claude Max 2 plan's 5-hour limit is used up", notBefore: at(3600) });
    await c.silence.sweep(at(630));
    const all = await c.lines(c.company.id, c.ceo.id);
    expect(all).toHaveLength(1);
    expect(all[0]).toContain(`Your message from ${hm(30)}`);
    expect(all[0]).toContain("held: the Claude Max 2 plan's 5-hour limit is used up");
  });

  it("starts a run for a message sent mid-run that nothing is queued for, not reading the earlier run's end as its own", async () => {
    const c = await setup();
    await sentMidRun(c);
    await c.silence.sweep(at(630));
    expect(c.notified).toHaveLength(1);
    const [line] = await c.lines(c.company.id, c.ceo.id);
    expect(line).toContain("none has taken up your message");
    expect(line).toContain(RESTARTED_WORDS);
  });

  it("waits for the reply of the run that claimed a message, not any reply posted after it was sent", async () => {
    const c = await setup();
    const first = await c.chatRun(c.company.id, c.ceo.id, 1, { endedAt: at(60), outcome: "end_turn" });
    await c.owner(c.company.id, c.ceo.id, 0, { runId: first.id });
    const later = await c.chatRun(c.company.id, c.ceo.id, 70, { lastEventAt: at(80) });
    await c.owner(c.company.id, c.ceo.id, 30, { runId: later.id });
    await c.reply(c.company.id, c.ceo.id, 60, first.id);
    await c.silence.sweep(at(250));
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain("is working on your message");
    await c.reply(c.company.id, c.ceo.id, 260, later.id);
    await c.silence.sweep(at(600));
    expect(await c.lines(c.company.id, c.ceo.id)).toHaveLength(1);
  });

  it("does not count a card result as the answer, but does count the PA's \"Passing this to the CEO.\"", async () => {
    const c = await setup();
    const run = await c.chatRun(c.company.id, c.ceo.id, 1, { endedAt: at(10), outcome: "end_turn" });
    await c.owner(c.company.id, c.ceo.id, 0, { runId: run.id });
    await c.reply(c.company.id, c.ceo.id, 20, null, "Done: the update is live.");
    const paRun = await c.chatRun(c.company.id, c.pa.id, 1, { endedAt: at(30), outcome: "end_turn" });
    await c.owner(c.company.id, c.pa.id, 0, { runId: paRun.id });
    await c.reply(c.company.id, c.pa.id, 20, null, HOLDING);
    await c.silence.sweep(at(200));
    expect(await c.lines(c.company.id, c.ceo.id)).toHaveLength(1);
    expect(await c.lines(c.company.id, c.pa.id)).toEqual([]);
  });

  it("keeps the waiting message in the run's prompt after a day of its own lines on a paused company", async () => {
    const c = await setup();
    await c.db.update(companies).set({ paused: true }).where(eq(companies.id, c.company.id));
    await c.owner(c.company.id, c.ceo.id, 0);
    for (let s = 200; s < 86_400; s += s < 3600 ? 300 : 3600) await c.silence.sweep(at(s));
    expect((await c.lines(c.company.id, c.ceo.id)).length).toBeGreaterThan(30);
    const prompt = await chatService(c.db, { notify: async () => {}, workspaceRoot: "/ws" }).prompt(c.company.id, c.ceo.id);
    expect(prompt).toContain("Owner: Where are we on the update?");
    expect(prompt).not.toContain(SILENCE_MARK);
  });

  it("marks its lines as push-handled so the chat push sweep never pages the owner for them", async () => {
    const c = await setup();
    // A quiet-hours window that does not cover now, so a silence line left unmarked would be pushed (or flagged) by chat-push.
    const hour = T0.getUTCHours();
    const pad = (n: number) => String(n).padStart(2, "0");
    await c.req("PUT", "/api/notification-settings", { quietHours: { start: `${pad((hour + 1) % 24)}:00`, end: `${pad((hour + 2) % 24)}:00`, timeZone: "UTC" } });
    await c.owner(c.company.id, c.ceo.id, 0);
    await c.silence.sweep(at(185));
    const [row] = await c.db.select().from(ownerChatMessages).where(and(eq(ownerChatMessages.companyId, c.company.id), eq(ownerChatMessages.role, "system")));
    expect(row!.text).toContain(SILENCE_MARK);
    expect(row!.pushHandledAt).toEqual(at(185));

    // Past the two-minute batch window: BOS-3866's push sweep has nothing to push or flag for the line.
    c.setClock(600);
    expect(await c.chatPush.sweep()).toMatchObject({ pushed: 0 });
    expect(await c.db.select().from(notifications)).toEqual([]);
  });

  it("is part of the minute sweep, and runs while a runner is being restarted", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.ceo.id, reason: CHAT_REASON, status: "queued", statusReason: RUNNER_OFFLINE });
    c.setClock(200);
    await c.sweeps.run();
    const [line] = await c.lines(c.company.id, c.ceo.id);
    expect(line).toContain("the runner is offline, in a restart or an update swap");
  });
});
