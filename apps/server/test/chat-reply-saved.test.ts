import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { ownerChatMessages, runners } from "../src/db/schema.js";
import { signedInOwner } from "./helpers/owner-session.js";

vi.mock("../src/services/wiki.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/wiki.js")>();
  return { ...actual, missingPageNote: async () => { throw new Error("wiki read failed"); } };
});

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

type Start = Extract<RunnerCommand, { type: "run.start" }>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const pa = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Pat", template: "assistant", model: "haiku-test" })).json();
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runner!, { seq: ++seq, at: new Date().toISOString(), event });
  const until = async (what: string, cond: () => Promise<boolean>) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const starts = () => sent.filter((x): x is Start => x.type === "run.start");
  return { ...built, db, req, company, ceo, worker, pa, sent, emit, until, starts };
}

describe("a written chat reply is saved even when its notes fail (BOS-4870)", () => {
  it("saves the bare reply text and shows it when building the notes throws", async () => {
    const c = await setup();
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "What changed?" });
    await c.scheduler.tick();
    const start = c.starts().at(-1)!;
    await c.emit({ type: "run.update", runId: start.runId, update: { kind: "agent_message", text: "Everything is done." } });
    await c.emit({ type: "run.ended", runId: start.runId, stopReason: "end_turn", error: null });
    await c.until("the reply or a silent-end line", async () => {
      const rows = await c.db.select().from(ownerChatMessages).where(eq(ownerChatMessages.runId, start.runId));
      return rows.some((m) => m.role === "assistant" || (m.role === "system" && m.text.includes("finished without a reply")));
    });
    const rows = await c.db.select().from(ownerChatMessages).where(eq(ownerChatMessages.runId, start.runId));
    expect(rows.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(["Everything is done."]);
    const items = (await c.req("GET", `/api/companies/${c.company.id}/chat`)).json().items as Array<{ role: string; text: string }>;
    expect(items.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(["Everything is done."]);
  });
});

describe("owner chat runs are marked for the runner's silent-turn retry (BOS-4870)", () => {
  it("marks an ordinary agent's owner chat, and does not mark a personal assistant's chat", async () => {
    const c = await setup();
    await c.req("PATCH", `/api/agents/${c.pa.id}`, { paused: false });
    c.sent.length = 0;
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "What are you on?", agentId: c.worker.id });
    await c.scheduler.tick();
    const workerStart = c.starts().find((s) => s.agentId === c.worker.id)!;
    expect(workerStart.ownerChat).toBe(true);
    expect(workerStart.boardToolsOnly).toBeUndefined();

    c.sent.length = 0;
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "What is open?", agentId: c.pa.id });
    await c.scheduler.tick();
    const paStart = c.starts().find((s) => s.agentId === c.pa.id)!;
    expect(paStart.ownerChat).toBeUndefined();
  });
});
