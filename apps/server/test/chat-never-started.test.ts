// BOS-4404: on 17 Dec about 75 CEO chat runs in a row ended "lost: never started" or "cancelled" and the owner
// waited 7 hours for a reply. These tests replay that pattern on the server: a chat run the runner never starts,
// the never-started sweep ending it, then the runner's late "cancelled" answer to the sweep's stop.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import WebSocket from "ws";
import { PROTOCOL_VERSION, type RunnerCommand, type RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { runnerIngestWaiting } from "../src/routes/runner-socket.js";
import { openPglite } from "../src/db/client.js";
import { ownerChatMessages, runners, runs, wakes } from "../src/db/schema.js";
import { CHAT_RETRY_GIVE_UP_MS, START_RETRY_NOTE, SILENCE_MARK, chatRetryDelayMs } from "../src/services/chat.js";
import { neverStartedTries } from "../src/services/sweeps.js";
import { signedInOwner } from "./helpers/owner-session.js";

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

/** Waits, with a deadline, for the socket to hand an event to the server's queue. */
async function waitUntilQueued() {
  const deadline = Date.now() + 10_000;
  while (runnerIngestWaiting() === 0) {
    if (Date.now() > deadline) throw new Error("the event never reached the server's queue");
    await new Promise((r) => setTimeout(r, 10));
  }
}

type Start =Extract<RunnerCommand, { type: "run.start" }>;
const MIN = 60_000;

async function setup(opts: { listen?: boolean } = {}) {
  const { db, close: closeDb } = await openPglite();
  // The app's clock is real time plus `offset`; each test moves it on.
  let offset = 0;
  const clock = () => new Date(Date.now() + offset);
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: clock });
  if (opts.listen) await built.app.listen({ host: "127.0.0.1", port: 0 });
  close = async () => (await built.app.close(), await closeDb());
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string; token: string };
  await db.update(runners).set({ bootId: "boot-1" });
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  const connect = () => built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runner!, { seq: ++seq, at: clock().toISOString(), event });
  const advance = (ms: number) => (offset += ms);
  const sweep = async () => (await req("POST", "/api/sweep")).json() as { neverStartedRuns: number };
  const chat = async () => (await req("GET", `/api/companies/${company.id}/chat`)).json().items as Array<{ role: string; text: string }>;
  // BOS-3659: the 180 s silence lines are a separate kind of line; these tests count the "couldn't start" line only.
  const startLines = async () => (await chat()).filter((m) => m.role === "system" && !m.text.startsWith(SILENCE_MARK));
  const chatStarts = () => sent.filter((c): c is Start => c.type === "run.start" && !!c.boardToolsOnly);
  return { ...built, db, req, company, ceo, reg, sent, connect, emit, advance, sweep, chat, startLines, chatStarts, clock };
}

describe("a chat run that never starts (BOS-4404)", () => {
  it("retries with back-off instead of looping: at most 3 runs in 20 minutes, one updated chat line, one flag, and each run keeps its 'lost' outcome", async () => {
    const c = await setup();
    c.connect();
    // Past the runner's settling time, as on 17 Dec (the runner had been up for hours).
    c.advance(11 * MIN);
    await c.db.delete(wakes);
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Why did the merges stop?" });
    const answered = new Set<string>();
    // 20 minutes of the 17 Dec pattern: the runner never sends "started"; when the sweep ends the run and tells the
    // runner to drop it, the runner answers "cancelled".
    for (let minute = 0; minute < 20; minute++) {
      await c.scheduler.tick();
      await c.sweep();
      for (const cmd of c.sent) {
        if (cmd.type !== "run.cancel" || answered.has(cmd.runId)) continue;
        answered.add(cmd.runId);
        await c.emit({ type: "run.ended", runId: cmd.runId, stopReason: "cancelled", error: null });
      }
      c.advance(MIN);
    }
    const started = c.chatStarts();
    // At once, then 5 minutes later; the old code started a new run about every 3 minutes, two wakes per loss.
    expect(started.length).toBeGreaterThanOrEqual(2);
    expect(started.length).toBeLessThanOrEqual(3);
    // A run is ended once: the runner's late "cancelled" doesn't rewrite "lost: never started".
    for (const s of started.filter((s) => answered.has(s.runId))) {
      expect((await c.db.select({ outcome: runs.outcome }).from(runs).where(eq(runs.id, s.runId)))[0]!.outcome).toBe("lost: never started");
    }
    // One retry wake per lost run (the sweep no longer adds its own for chat, and a late end fires no hook).
    const retries = await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.ceo.id), eq(wakes.note, START_RETRY_NOTE)));
    expect(retries).toHaveLength(answered.size);
    expect(retries.filter((w) => w.note?.includes("the earlier start never began"))).toEqual([]);
    // One line in the chat, updated with each failure, saying when the next try is.
    const lines = await c.startLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toMatch(/^CEO couldn't start \(.+\)\. Boss Man is trying again at \d\d:\d\d UTC; your message is kept\. Tries so far: \d\./);
    // The owner is flagged once, on the second failure in a row.
    const feed = (await c.req("GET", "/api/notifications")).json().items as Array<{ level: string; title: string }>;
    expect(feed.filter((n) => n.title === "CEO couldn't start to answer your chat message")).toMatchObject([{ level: "flag" }]);
    // 20 rounds of tick and sweep are slow work, past the 30 s default on a slow machine; this limit still catches a hang.
  }, 120_000);

  it("leaves the give-up line for the owner's phone, and not the 'trying again' one (BOS-3866)", async () => {
    const c = await setup();
    c.connect();
    c.advance(11 * MIN);
    await c.db.delete(wakes);
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Status?" });
    const lines = async () => (await c.db.select({ text: ownerChatMessages.text, handled: ownerChatMessages.pushHandledAt }).from(ownerChatMessages).where(eq(ownerChatMessages.role, "system"))).filter((m) => !m.text.startsWith(SILENCE_MARK));
    await c.scheduler.tick();
    c.advance(4 * MIN);
    expect((await c.sweep()).neverStartedRuns).toBe(1);
    expect(await lines()).toEqual([{ text: expect.stringContaining("trying again"), handled: expect.any(Date) }]);
    await c.scheduler.tick();
    c.advance(CHAT_RETRY_GIVE_UP_MS);
    expect((await c.sweep()).neverStartedRuns).toBe(1);
    expect(await lines()).toEqual([{ text: expect.stringContaining("Boss Man has stopped trying"), handled: null }]);
  });

  it("a new owner message ends the back-off at once", async () => {
    const c = await setup();
    c.connect();
    c.advance(11 * MIN);
    await c.db.delete(wakes);
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Status?" });
    // Two lost runs: the second failure is held for 5 minutes.
    for (let i = 0; i < 2; i++) {
      await c.scheduler.tick();
      c.advance(4 * MIN);
      expect((await c.sweep()).neverStartedRuns).toBe(1);
    }
    await c.scheduler.tick();
    const held = c.chatStarts().length;
    expect(held).toBe(2);
    expect((await c.db.select().from(wakes).where(eq(wakes.status, "deferred"))).map((w) => w.note)).toEqual([START_RETRY_NOTE]);
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Are you there?" });
    await c.scheduler.tick();
    expect(c.chatStarts()).toHaveLength(held + 1);
  });

  it("BOS-3659: a message sent while an earlier one was being answered backs off like any other", async () => {
    const c = await setup();
    c.connect();
    c.advance(11 * MIN);
    await c.db.delete(wakes);
    // Chat rows are stamped by the database, runs by the app clock: one clock in production, 11 minutes apart here.
    const onAppClock = (text: string) => c.db.update(ownerChatMessages).set({ createdAt: c.clock() }).where(eq(ownerChatMessages.text, text));
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Status?" });
    await onAppClock("Status?");
    await c.scheduler.tick();
    const first = c.chatStarts()[0]!;
    c.advance(MIN);
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "And the merges?" });
    await onAppClock("And the merges?");
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "agent_message", text: "All fine." } });
    c.advance(MIN);
    // The reply is saved after the event returns.
    await vi.waitFor(async () => expect(await c.db.update(ownerChatMessages).set({ createdAt: c.clock() }).where(eq(ownerChatMessages.role, "assistant")).returning()).toHaveLength(1), { timeout: 10_000 });
    await c.emit({ type: "run.ended", runId: first.runId, stopReason: "end_turn", error: null });
    for (let i = 0; i < 2; i++) {
      await c.scheduler.tick();
      c.advance(4 * MIN);
      expect((await c.sweep()).neverStartedRuns).toBe(1);
    }
    expect((await c.db.select().from(wakes).where(eq(wakes.status, "deferred"))).map((w) => w.note)).toEqual([START_RETRY_NOTE]);
  });

  it("backs off at once, 5, 15, then every 30 minutes; the retry count is read anywhere in a wake's note", () => {
    expect([1, 2, 3, 4, 9].map((n) => chatRetryDelayMs(n) / MIN)).toEqual([0, 5, 15, 30, 30]);
    const mark = (n: number) => `[Boss Man started this again: the earlier start never began (retry ${n} of 2)]`;
    // On 17 Dec a note joined the wake after the mark, and the old end-anchored match read 0 again.
    expect(neverStartedTries(`Work on it.\n\n${mark(1)}\n\nThe last chat run ended without a reply; asked again once.`)).toBe(1);
    expect(neverStartedTries(`${mark(1)}\n\n${mark(2)}`)).toBe(2);
    expect(neverStartedTries(null)).toBe(0);
  });
});

describe("a run the runner says is still setting up (BOS-4404)", () => {
  it("is left alone while its setup reports are fresh, and once they stop it is lost with the last step named, in the chat too", async () => {
    const c = await setup();
    c.connect();
    c.advance(11 * MIN);
    await c.db.delete(wakes);
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Hello?" });
    await c.scheduler.tick();
    const [run] = await c.db.select().from(runs).where(eq(runs.agentId, c.ceo.id));
    const [runner] = await c.db.select().from(runners).where(eq(runners.id, c.reg.runnerId));
    // Opening the session is slow: the runner reports it 2 and 4 minutes in; 5 minutes after launch the run is alive.
    c.advance(2 * MIN);
    await c.runners.setupSeen(runner!, run!.id, "tools check", c.clock());
    c.advance(2 * MIN);
    await c.runners.setupSeen(runner!, run!.id, "session open", c.clock());
    c.advance(MIN);
    expect((await c.sweep()).neverStartedRuns).toBe(0);
    // The reports stop (the runner went quiet): 3 minutes after the last one it is lost, naming the step.
    c.advance(3 * MIN);
    expect((await c.sweep()).neverStartedRuns).toBe(1);
    const [ended] = await c.db.select({ outcome: runs.outcome, setupStep: runs.setupStep }).from(runs).where(eq(runs.id, run!.id));
    expect(ended).toEqual({ outcome: "lost: never started (last step: session open)", setupStep: "session open" });
    const lines = await c.startLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toContain("last step: session open");
  });

  it("a run.setup message on the socket is kept on the run at once, even while the event queue is held", async () => {
    const c = await setup({ listen: true });
    const port = (c.app.server.address() as { port: number }).port;
    const ingest = c.runners.ingest.bind(c.runners);
    // The event queue is held until the end of the test: the setup report must not wait behind it.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    c.runners.ingest = async (...a: Parameters<typeof ingest>) => (await gate, ingest(...a));
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/runner/connect`, { headers: { authorization: `Bearer ${c.reg.token}` } });
    await new Promise((r) => ws.on("open", r));
    const welcomed = new Promise((r) => ws.on("message", (raw) => JSON.parse(String(raw)).type === "welcome" && r(null)));
    ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, runnerVersion: "test", imageVersion: null, bootId: "boot-1" }));
    await welcomed;
    c.advance(11 * MIN);
    await c.db.delete(wakes);
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Hello?" });
    await c.scheduler.tick();
    const [run] = await c.db.select().from(runs).where(eq(runs.agentId, c.ceo.id));
    ws.send(JSON.stringify({ type: "event", entry: { seq: 1, at: c.clock().toISOString(), event: { type: "runner.log", level: "info", message: "busy" } } }));
    await waitUntilQueued();
    ws.send(JSON.stringify({ type: "run.setup", runId: run!.id, step: "agent start" }));
    const deadline = Date.now() + 10_000;
    let step: string | null = null;
    while (step === null) {
      if (Date.now() > deadline) throw new Error("the setup step was never kept");
      step = (await c.db.select({ s: runs.setupStep }).from(runs).where(eq(runs.id, run!.id)))[0]!.s;
      if (step === null) await new Promise((r) => setTimeout(r, 10));
    }
    expect(step).toBe("agent start");
    // Let the held event through (the queue counter is shared by every test in this file).
    const acked = new Promise((r) => ws.on("message", (raw) => JSON.parse(String(raw)).type === "ack" && r(null)));
    release();
    await acked;
    ws.close();
  });
});

describe("a run whose 'started' waits in the server's own event queue (BOS-4404)", () => {
  it("is not ended as never started while the runner's earlier events are still being applied", async () => {
    const c = await setup({ listen: true });
    const port = (c.app.server.address() as { port: number }).port;
    // Hold every event the socket hands to ingest until `release`, as a slow card re-check on each event did.
    let release!: () => void;
    let gate = new Promise<void>((r) => (release = r));
    const ingest = c.runners.ingest.bind(c.runners);
    c.runners.ingest = async (...a: Parameters<typeof ingest>) => (await gate, ingest(...a));
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/runner/connect`, { headers: { authorization: `Bearer ${c.reg.token}` } });
    await new Promise((r) => ws.on("open", r));
    const welcomed = new Promise((r) => ws.on("message", (raw) => JSON.parse(String(raw)).type === "welcome" && r(null)));
    ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, runnerVersion: "test", imageVersion: null, bootId: "boot-1" }));
    await welcomed;
    c.advance(11 * MIN);
    await c.db.delete(wakes);
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Hello?" });
    await c.scheduler.tick();
    const [run] = await c.db.select().from(runs).where(eq(runs.agentId, c.ceo.id));
    // The runner's next event is stuck behind the gate; a "started" sent after it would be too.
    ws.send(JSON.stringify({ type: "event", entry: { seq: 1, at: c.clock().toISOString(), event: { type: "runner.log", level: "info", message: "busy" } } }));
    await waitUntilQueued();
    c.advance(4 * MIN);
    expect((await c.sweep()).neverStartedRuns).toBe(0);
    expect((await c.db.select({ endedAt: runs.endedAt }).from(runs).where(eq(runs.id, run!.id)))[0]!.endedAt).toBeNull();
    // Once the queue has caught up and the run still has said nothing, it is lost as before.
    const acked = new Promise((r) => ws.on("message", (raw) => JSON.parse(String(raw)).type === "ack" && r(null)));
    gate = Promise.resolve();
    release();
    await acked;
    expect((await c.sweep()).neverStartedRuns).toBe(1);
    ws.close();
  });
});
