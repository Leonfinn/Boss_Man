import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ACT_LEVEL_AVAILABLE, __setActLevelUnlockedForTests, type RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, decisions, runners } from "../src/db/schema.js";

// BOS-339: the act level. The owner approved "build now, disabled": the code is present and tested, but while
// ACT_LEVEL_AVAILABLE is false the setting is refused and any stored "act" reads as "advise". These tests drive
// the act path by unlocking it for the test only and writing the mode into the database (as a future unlock
// would), and prove the lock as well.

// Band B, CEO tier: a delete of an entry directly in /tmp (TEMP_CLEANUP_RULE sends it to the CEO), the rules judge allows it.
const BAND_B_CEO = "rm -rf /tmp/bm-probe-xyz && echo done";

let ctx: Awaited<ReturnType<typeof setup>>;
const logged: string[] = [];

const answerAllow = () => Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: '{"verdict":"allow","reason":"ok"}' } }] }), { status: 200, headers: { "content-type": "application/json" } }));

async function setup(reply: () => Promise<Response> = answerAllow) {
  const { db, close } = await openPglite();
  const fakeFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (!url.endsWith("/chat/completions")) throw new Error(`unexpected outside call: ${url}`);
    return reply();
  }) as typeof fetch;
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: fakeFetch, now: () => new Date() });
  vi.spyOn(built.app.log, "error").mockImplementation(((m: unknown) => void logged.push(String(m))) as never);
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Senior Developer" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${companyId}/runner`)).json() as { runnerId: string };
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(runner!.id, (cmd) => (sent.push(cmd), true));
  let seq = 0;
  // Writes the mode straight into the row, past the PATCH guard: what a future unlock would leave stored.
  const forceMode = (mode: string) => db.update(companies).set({ permissionJudge: mode as never }).where(eq(companies.id, companyId));
  // Writes the fence mode straight into the row, past the PATCH guard (enforce is locked until BOS-323).
  const forceFence = (mode: string) => db.update(companies).set({ fenceMode: mode as never }).where(eq(companies.id, companyId));
  const turnOnModel = () => req("PUT", `/api/companies/${companyId}/second-opinion`, { enabled: true, baseUrl: "https://models.example/v1/", model: "some/model", secretId: null });
  const ask = async (command: string, opts: { fenced?: boolean } = {}) => {
    const runId = randomUUID();
    const requestId = randomUUID();
    const at = new Date().toISOString();
    await built.runners.ingest(runner!, { seq: ++seq, at, event: { type: "run.started", runId, agentId: dev.id, acpSessionId: "s", model: null, ...(opts.fenced ? { fenced: true } : {}) } });
    await built.runners.ingest(runner!, { seq: ++seq, at, event: { type: "run.permission_request", runId, requestId, title: "Clean up", kind: "execute", rawInput: { command }, options: [] } as never });
    const [d] = await db.select().from(decisions).where(eq(decisions.dedupeKey, `permission:${requestId}`));
    return d!;
  };
  return { ...built, db, close, req, companyId, ask, sent, forceMode, forceFence, turnOnModel };
}

beforeEach(async () => {
  logged.length = 0;
  ctx = await setup();
});
afterEach(async () => {
  __setActLevelUnlockedForTests(false);
  await ctx.app.close();
  await ctx.close();
});

const reload = async (id: string) => (await ctx.db.select().from(decisions).where(eq(decisions.id, id)))[0]!;

describe("act level: the lock (BOS-339)", () => {
  it("the server refuses to set act while the level is locked", async () => {
    expect(ACT_LEVEL_AVAILABLE).toBe(false);
    const r = await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { permissionJudge: "act" });
    expect(r.statusCode).toBe(400);
    expect((r.json() as { error: string }).error).toMatch(/not switched on yet/);
  });

  it("even a stored act does not act while the level is locked: the card stays open and reads as advise", async () => {
    await ctx.forceMode("act");
    const d = await ctx.ask(BAND_B_CEO, { fenced: true });
    const after = await reload(d.id);
    expect(after.status).toBe("open");
    expect((after.context as { judge?: { mode: string } }).judge?.mode).toBe("advise");
  });

  it("once unlocked, act on a fenced host needs no model; on an unfenced host it needs the model second opinion on", async () => {
    __setActLevelUnlockedForTests(true);
    // Fenced (watch or enforce) is let through: the rules judge may act alone.
    await ctx.forceFence("watch");
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { permissionJudge: "act" })).statusCode).toBe(200);
    // Unfenced with the model off is refused.
    await ctx.forceFence("off");
    await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { permissionJudge: "advise" });
    const r = await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { permissionJudge: "act" });
    expect(r.statusCode).toBe(400);
    expect((r.json() as { error: string }).error).toMatch(/model second opinion switched on/);
    // Unfenced with the model on is allowed.
    await ctx.turnOnModel();
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { permissionJudge: "act" })).statusCode).toBe(200);
  });
});

describe("act level: settling a card (BOS-339)", () => {
  it("on a fenced run the rules judge alone settles a band-B CEO-tier card; the runner is told and it reads as the judge's", async () => {
    __setActLevelUnlockedForTests(true);
    await ctx.forceMode("act");
    const d = await ctx.ask(BAND_B_CEO, { fenced: true });
    const after = await reload(d.id);
    expect(after.status).toBe("answered");
    expect(after.answer).toBe("Allow once");
    expect((after.context as { settled?: { name: string; by?: string } }).settled).toMatchObject({ name: "the permission judge", by: "judge" });
    expect(ctx.sent.some((c) => c.type === "permission.decide" && c.verdict === "allow")).toBe(true);
  });

  it("on an unfenced run both judges must allow: the model on and allowing settles the card", async () => {
    __setActLevelUnlockedForTests(true);
    await ctx.forceMode("act");
    await ctx.turnOnModel();
    const d = await ctx.ask(BAND_B_CEO);
    // The model is asked in the background (the runner's events don't wait on it); the card settles when it answers.
    await ctx.decisions.drainSecondOpinions();
    const after = await reload(d.id);
    expect(after.status).toBe("answered");
    expect((after.context as { settled?: { by?: string } }).settled?.by).toBe("judge");
  });

  it("on an unfenced run the handler returns before a slow model answers, and the card then settles", async () => {
    __setActLevelUnlockedForTests(true);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    ctx.close && (await ctx.close());
    ctx = await setup(async () => (await gate, answerAllow()));
    await ctx.forceMode("act");
    await ctx.turnOnModel();
    // ask() resolves only if the permission handler returned while the model call was still held.
    const d = await ctx.ask(BAND_B_CEO);
    expect((await reload(d.id)).status).toBe("open");
    release();
    await ctx.decisions.drainSecondOpinions();
    expect((await reload(d.id)).status).toBe("answered");
  });

  it("on an unfenced run a model deny leaves the card open", async () => {
    __setActLevelUnlockedForTests(true);
    ctx.close && (await ctx.close());
    ctx = await setup(() => Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: '{"verdict":"deny","reason":"no"}' } }] }), { status: 200, headers: { "content-type": "application/json" } })));
    await ctx.forceMode("act");
    await ctx.turnOnModel();
    const d = await ctx.ask(BAND_B_CEO);
    await ctx.decisions.drainSecondOpinions();
    expect((await reload(d.id)).status).toBe("open");
  });

  it("a runner's fenced claim does not count when the company's fence is off", async () => {
    __setActLevelUnlockedForTests(true);
    await ctx.forceMode("act");
    await ctx.forceFence("off");
    const d = await ctx.ask(BAND_B_CEO, { fenced: true });
    // Treated as unfenced with the model off: stays open.
    expect((await reload(d.id)).status).toBe("open");
  });

  it("on an unfenced run with the model off the card stays open", async () => {
    __setActLevelUnlockedForTests(true);
    await ctx.forceMode("act");
    const d = await ctx.ask(BAND_B_CEO);
    expect((await reload(d.id)).status).toBe("open");
  });

  it("an owner-tier card (a push, a secret) is never settled", async () => {
    __setActLevelUnlockedForTests(true);
    await ctx.forceMode("act");
    const push = await ctx.ask("git push origin HEAD:main", { fenced: true });
    const secret = await ctx.ask("rm -rf /tmp/bm-x && env", { fenced: true });
    expect((await reload(push.id)).status).toBe("open");
    expect((await reload(push.id)).tier).toBe("owner");
    expect((await reload(secret.id)).status).toBe("open");
  });

  // BOS-339 review: the judge settles in the background (the model answers up to 5 s after the card was inserted),
  // and a dropped CEO wake in that window moves the card to the owner. answer() re-reads the tier and ladder then,
  // and the close is also guarded on tier "ceo", so the judge's answer refuses and the owner's card stays open.
  async function slowModelAsk() {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    ctx.close && (await ctx.close());
    ctx = await setup(async () => (await gate, answerAllow()));
    await ctx.forceMode("act");
    await ctx.turnOnModel();
    const d = await ctx.ask(BAND_B_CEO);
    expect((await reload(d.id)).status).toBe("open");
    return { d, release };
  }

  it("the judge never settles a card that moved to the owner's tier before its answer landed", async () => {
    __setActLevelUnlockedForTests(true);
    const { d, release } = await slowModelAsk();
    // The CEO's wake is dropped while the model is still answering: the ladder hands the card to the owner.
    await ctx.db.update(decisions).set({ tier: "owner" }).where(eq(decisions.id, d.id));
    release();
    await ctx.decisions.drainSecondOpinions();
    const after = await reload(d.id);
    expect(after.status).toBe("open");
    expect(after.tier).toBe("owner");
    expect((after.context as { settled?: unknown }).settled).toBeUndefined();
  });

  it("the judge refuses a card whose stored ladder rung moved past the CEO", async () => {
    __setActLevelUnlockedForTests(true);
    const { d, release } = await slowModelAsk();
    const context = { ...(d.context as object), ladder: { rung: "owner", since: new Date().toISOString(), ticketId: null, about: [], hops: [] } };
    await ctx.db.update(decisions).set({ context }).where(eq(decisions.id, d.id));
    release();
    await ctx.decisions.drainSecondOpinions();
    expect((await reload(d.id)).status).toBe("open");
  });
});
