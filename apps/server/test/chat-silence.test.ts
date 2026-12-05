// BOS-3659: an owner chat message nobody answers for 180 s gets a Boss Man line saying why, again every 5 minutes at most,
// and a chat run that was cut off before it replied is started again. Each case seeds the rows a live server records
// (a chat run with purpose "chat", an owner message with no run, a deferred wake with its status reason).
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, ownerChatMessages, runs, wakes } from "../src/db/schema.js";
import { CHAT_REASON, RUNNER_OFFLINE } from "../src/services/chat.js";
import { chatSilenceService, MAX_RESTARTS, RESTARTED_WORDS, SILENCE_MARK } from "../src/services/chat-silence.js";
import { HELD_CHAT } from "../src/services/fair-share.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const T0 = new Date("2026-12-04T20:00:00Z");
const at = (secs: number) => new Date(T0.getTime() + secs * 1000);

async function setup() {
  let clock = T0;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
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
  return { ...built, db, req, company, ceo, other, pa, notified, silence, owner, chatRun, lines, setClock };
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
    expect(line).toContain("Your message from 20:00 UTC has waited 3 min");
    expect(line).toContain("started at 19:56 UTC");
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

  it("says nothing for a message that was answered, and nothing in another company's chat", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    await c.db.insert(ownerChatMessages).values({ companyId: c.company.id, agentId: c.ceo.id, role: "assistant", text: "On it.", createdAt: at(100) });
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
    await c.chatRun(c.company.id, c.ceo.id, -170, { endedAt: at(13), outcome: "cancelled" });
    await c.silence.sweep(at(75));
    expect(c.notified).toMatchObject([{ agentId: c.ceo.id, reason: CHAT_REASON }]);
    const [line] = await c.lines(c.company.id, c.ceo.id);
    expect(line).toContain("ended at 20:00 UTC before it replied (it was cancelled");
    expect(line).toContain(`${RESTARTED_WORDS} just now`);
  });

  it("says a run that never began was cut off for that, in words", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    await c.chatRun(c.company.id, c.ceo.id, -183, { endedAt: at(0), outcome: "lost: never started" });
    await c.silence.sweep(at(190));
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain("the runner never confirmed it had started, within 3 minutes");
    expect(c.notified).toHaveLength(1);
  });

  it("stops after 3 restarts with a line that says so", async () => {
    const c = await setup();
    await c.owner(c.company.id, c.ceo.id, 0);
    await c.chatRun(c.company.id, c.ceo.id, -170, { endedAt: at(13), outcome: "cancelled" });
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
    await c.chatRun(c.company.id, c.ceo.id, -100, { endedAt: at(10), outcome: "cancelled", cancelRequestedAt: at(9) });
    await c.silence.sweep(at(200));
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain("was stopped by hand at 20:00 UTC, so I did not start it again");
    expect(c.notified).toEqual([]);

    await c.owner(c.company.id, c.pa.id, 0);
    await c.chatRun(c.company.id, c.pa.id, -100, { endedAt: at(10), outcome: "end_turn" });
    await c.silence.sweep(at(200));
    expect((await c.lines(c.company.id, c.pa.id))[0]).toContain('ended at 20:00 UTC without a reply (it ended its turn without writing one; stop reason "end_turn")');
    expect(c.notified).toEqual([]);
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
    expect((await c.lines(c.company.id, c.ceo.id))[0]).toContain("held: the Claude Max 2 plan's 5-hour limit is used up, until 21:00 UTC");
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
    expect((await c.lines(c.company.id, c.pa.id))[0]).toContain("Pip's chat run started at 19:59 UTC");
    expect(await c.lines(c.company.id, c.ceo.id)).toEqual([]);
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
