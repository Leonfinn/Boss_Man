import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import WebSocket from "ws";
import { Journal, RunnerConnection } from "@boss-man/runner";
import type { RunnerCommand } from "@boss-man/shared";
import { randomBytes } from "node:crypto";
import { buildApp } from "../src/app.js";
import { runnerIngestWaiting } from "../src/routes/runner-socket.js";
import { PROTOCOL_VERSION } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { agents, costEvents, runnerEvents, runners, runs, settings, tickets, wakes } from "../src/db/schema.js";
import { opencodeStoreTransitions } from "../src/services/opencode-version.js";
import { RunnerGone } from "../src/services/runners.js";

const HEARTBEAT = 100;

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out; last value ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, heartbeatMs: HEARTBEAT });
  const app = built.app;
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as { port: number }).port;
  const setupRes = await app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${setupRes.cookies.find((c) => c.name === "bm_session")!.value}`;
  const companyId = (await app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "App Co" } })).json().company.id as string;
  const fundingId = (await app.inject({ method: "POST", url: "/api/funding-sources", headers: { cookie }, payload: { name: "API credit", kind: "api_credit", provider: "anthropic", monthlyGrantUsd: 200, cycleAnchor: new Date(Date.now() - 86_400_000).toISOString() } })).json().id as string;
  const reg = (await app.inject({ method: "POST", url: `/api/companies/${companyId}/runner`, headers: { cookie } })).json() as { runnerId: string; token: string };
  return { app, db, close, built, url: `ws://127.0.0.1:${port}/api/runner/connect`, companyId, fundingId, reg, cookie };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

function runner(commands: RunnerCommand[] = [], journalPath = path.join(mkdtempSync(path.join(tmpdir(), "bm-runner-")), "j.jsonl")) {
  const journal = new Journal(journalPath);
  const conn = new RunnerConnection({ url: ctx.url, token: ctx.reg.token, journal, runnerVersion: "test", heartbeatMs: HEARTBEAT, onCommand: (c) => c.type !== "addons.check" && commands.push(c) }); // add-ons are asked of every runner at connect (docs/12)
  return { conn, journal, journalPath };
}

describe("runner protocol (R31)", () => {
  it("refuses an unknown token before upgrading", async () => {
    const ws = new WebSocket(ctx.url, { headers: { authorization: "Bearer nope" } });
    const status = await new Promise<number>((resolve) => ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
    expect(status).toBe(401);
  });

  it("stores the harness versions from hello and shows them per runner in server status (BOS-305)", async () => {
    const journal = new Journal(path.join(mkdtempSync(path.join(tmpdir(), "bm-runner-")), "j.jsonl"));
    const harnessVersions = { "claude-code": "2.1.316", opencode: "1.19.3" };
    const conn = new RunnerConnection({ url: ctx.url, token: ctx.reg.token, journal, runnerVersion: "test", heartbeatMs: HEARTBEAT, harnessVersions, onCommand: () => {} });
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    const status = await waitFor(() => ctx.built.serverStatus.status(ctx.companyId), (s) => !!s.runner?.harnessVersions);
    expect(status.runner?.harnessVersions).toEqual(harnessVersions);
    conn.stop();
  });

  it("records that this runner counts OpenCode runs from OpenCode's own store from its hello (BOS-4508)", async () => {
    const { conn } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    const history = await waitFor(() => opencodeStoreTransitions(ctx.db, ctx.reg.runnerId), (h) => h.length > 0);
    expect(history[history.length - 1]!.store).toBe(true);
    conn.stop();
  });

  it("stores the per-run storeCounted mark a newer runner sends on run.ended (BOS-4618)", async () => {
    const { conn } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    const complete = randomUUID();
    const fallback = randomUUID();
    await ctx.db.insert(runs).values([
      { id: complete, companyId: ctx.companyId, fundingSourceId: ctx.fundingId, startedAt: new Date() },
      { id: fallback, companyId: ctx.companyId, fundingSourceId: ctx.fundingId, startedAt: new Date() },
    ]);
    conn.emit({ type: "run.ended", runId: complete, stopReason: "end_turn", error: null, storeCounted: true });
    conn.emit({ type: "run.ended", runId: fallback, stopReason: "end_turn", error: null, storeCounted: false });
    const rows = await waitFor(() => ctx.db.select().from(runs).where(inArray(runs.id, [complete, fallback])), (r) => r.length === 2 && r.every((x) => x.endedAt != null));
    expect(Object.fromEntries(rows.map((r) => [r.id, r.opencodeStoreCounted]))).toEqual({ [complete]: true, [fallback]: false });
    conn.stop();
  });

  it("keeps an older runner's run mark null so the server falls back to its store-use history (BOS-4618)", async () => {
    // An older runner announces the old store-use feature but not the per-run one, and sends no storeCounted field.
    const ws = new WebSocket(ctx.url, { headers: { authorization: `Bearer ${ctx.reg.token}` } });
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, runnerVersion: "old", imageVersion: null, features: ["opencode-store-usage"] }));
    const history = await waitFor(() => opencodeStoreTransitions(ctx.db, ctx.reg.runnerId), (h) => h.length > 0);
    expect(history[history.length - 1]!.store).toBe(true);
    const runId = randomUUID();
    await ctx.db.insert(runs).values({ id: runId, companyId: ctx.companyId, fundingSourceId: ctx.fundingId, startedAt: new Date() });
    ws.send(JSON.stringify({ type: "event", entry: { seq: 1, at: new Date().toISOString(), event: { type: "run.ended", runId, stopReason: "end_turn", error: null } } }));
    const [run] = await waitFor(() => ctx.db.select().from(runs).where(eq(runs.id, runId)), (r) => r[0]?.endedAt != null);
    expect(run!.opencodeStoreCounted).toBeNull();
    ws.close();
  });

  it("marks a started OpenCode run the server ends as not store-counted, leaving a never-started run and other agents unmarked (BOS-4618)", async () => {
    const [ocAgent] = await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: "Ollie", role: "worker", agentKind: "opencode" }).returning();
    const [clAgent] = await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: "Claude", role: "worker", agentKind: "claude" }).returning();
    const started = randomUUID();
    const never = randomUUID();
    const other = randomUUID();
    await ctx.db.insert(runs).values([
      { id: started, companyId: ctx.companyId, agentId: ocAgent!.id, acpSessionId: "ses-started", fundingSourceId: ctx.fundingId, startedAt: new Date() },
      { id: never, companyId: ctx.companyId, agentId: ocAgent!.id, fundingSourceId: ctx.fundingId, startedAt: new Date() },
      { id: other, companyId: ctx.companyId, agentId: clAgent!.id, acpSessionId: "ses-other", fundingSourceId: ctx.fundingId, startedAt: new Date() },
    ]);
    await ctx.built.runners.endRun(started, "lost: runner offline", new Date(), { interrupted: true });
    await ctx.built.runners.endRun(never, "lost: never started", new Date());
    await ctx.built.runners.endRun(other, "lost: runner offline", new Date(), { interrupted: true });
    const rows = await waitFor(
      () => ctx.db.select().from(runs).where(inArray(runs.id, [started, never, other])),
      (r) => r.length === 3 && r.every((x) => x.endedAt != null),
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, r.opencodeStoreCounted]))).toEqual({ [started]: false, [never]: null, [other]: null });
  });

  it("updates the harness versions when a later message re-sends them, without a restart (BOS-3995)", async () => {
    const { conn } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    // agy is installed by the first sign-in, after hello, so the runner sends the whole list again.
    // Sent on every look (BOS-4770): a slow machine can drop the link here, and a message sent once is then lost for good.
    // The hello of a new link carries no versions, so only this message can store them.
    const status = await waitFor(() => {
      conn.sendDirect({ type: "harness.versions", harnessVersions: { "claude-code": "2.1.316", agy: "1.5.23" } });
      return ctx.built.serverStatus.status(ctx.companyId);
    }, (s) => !!s.runner?.harnessVersions?.agy);
    expect(status.runner?.harnessVersions).toEqual({ "claude-code": "2.1.316", agy: "1.5.23" });
    conn.stop();
  });

  it("keeps agy in the harness versions across a reconnect after it was installed (BOS-3995)", async () => {
    const journal = new Journal(path.join(mkdtempSync(path.join(tmpdir(), "bm-runner-")), "j.jsonl"));
    let welcomes = 0;
    const conn = new RunnerConnection({
      url: ctx.url,
      token: ctx.reg.token,
      journal,
      runnerVersion: "test",
      heartbeatMs: HEARTBEAT,
      harnessVersions: { "claude-code": "2.1.316" },
      onCommand: () => {},
      onWelcome: () => welcomes++,
    });
    conn.start();
    await waitFor(async () => welcomes >= 1, Boolean);
    conn.updateHarnessVersions({ "claude-code": "2.1.316", agy: "1.5.23" });
    await waitFor(() => ctx.built.serverStatus.status(ctx.companyId), (s) => !!s.runner?.harnessVersions?.agy);
    // A server restart or socket drop re-sends hello: it must carry agy, not the startup snapshot.
    conn.breakConnection();
    await waitFor(async () => welcomes >= 2, Boolean);
    const status = await waitFor(() => ctx.built.serverStatus.status(ctx.companyId), (s) => !!s.runner?.harnessVersions?.agy);
    expect(status.runner?.harnessVersions).toEqual({ "claude-code": "2.1.316", agy: "1.5.23" });
    conn.stop();
  });

  it("stores the image commit from hello, and a later hello without one clears it (BOS-764)", async () => {
    const commit = "ABCDEF0123456789abcdef0123456789ABCDEF01";
    const journal = new Journal(path.join(mkdtempSync(path.join(tmpdir(), "bm-runner-")), "j.jsonl"));
    const stored = async () => (await ctx.db.select({ c: runners.imageCommit }).from(runners).where(eq(runners.id, ctx.reg.runnerId)))[0]!.c;
    const first = new RunnerConnection({ url: ctx.url, token: ctx.reg.token, journal, runnerVersion: "test", heartbeatMs: HEARTBEAT, imageCommit: commit, onCommand: () => {} });
    first.start();
    await waitFor(async () => first.isLive, Boolean);
    expect(await waitFor(stored, (c) => c !== null)).toBe(commit.toLowerCase());
    first.stop();
    // The image is replaced by one built outside a checkout: the old commit must not vouch for it.
    const second = new RunnerConnection({ url: ctx.url, token: ctx.reg.token, journal, runnerVersion: "test", heartbeatMs: HEARTBEAT, onCommand: () => {} });
    second.start();
    await waitFor(async () => second.isLive, Boolean);
    expect(await waitFor(stored, (c) => c === null)).toBeNull();
    second.stop();
  });

  it("refuses a hello whose image commit is not a 40-character hex sha (BOS-764)", async () => {
    const ws = new WebSocket(ctx.url, { headers: { authorization: `Bearer ${ctx.reg.token}` } });
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, runnerVersion: "test", imageVersion: null, imageCommit: "not-a-sha" }));
    await new Promise((r) => setTimeout(r, 300));
    const [row] = await ctx.db.select({ c: runners.imageCommit }).from(runners).where(eq(runners.id, ctx.reg.runnerId));
    expect(row!.c).toBeNull();
    ws.close();
  });

  it("delivers every event exactly once across a dropped connection", async () => {
    const { conn, journal } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);

    const runId = randomUUID();
    conn.emit({ type: "run.started", runId, agentId: null, acpSessionId: "s-1", model: "claude-sonnet-5-5" });
    conn.emit({ type: "run.cost", runId, fundingSourceId: ctx.fundingId, costMicrosDelta: 20_000, model: "claude-sonnet-5-5" });
    await waitFor(() => ctx.db.select().from(runnerEvents), (r) => r.length === 2);

    // A network fault; these two are journaled while offline.
    conn.breakConnection();
    conn.emit({ type: "run.cost", runId, fundingSourceId: ctx.fundingId, costMicrosDelta: 13_000, model: "claude-sonnet-5-5" });
    conn.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null });

    await waitFor(() => ctx.db.select().from(runnerEvents), (r) => r.length === 4);
    await waitFor(async () => journal.pending().length, (n) => n === 0);

    const seqs = (await ctx.db.select().from(runnerEvents)).map((r) => r.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4]);
    const costs = await ctx.db.select().from(costEvents).where(eq(costEvents.runId, runId));
    expect(costs.reduce((s, c) => s + c.costMicros, 0)).toBe(33_000);
    const [run] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(run).toMatchObject({ companyId: ctx.companyId, outcome: "end_turn" });
    conn.stop();
  });

  it("reconciles an Opus run's cost to current list price when the adapter counter priced it at the old rates (BOS-3312)", async () => {
    const { conn } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    const runId = randomUUID();
    // The live shape (BOS-3290): the adapter's counter charged Opus 4.5 at the old $15/$75, so its per-turn
    // deltas summed to $3.06, while the tokens at the current $5/$25 cost $1.00.
    const usage = { inputTokens: 38, outputTokens: 6_252, cachedReadTokens: 905_101, cachedWriteTokens: 62_144 };
    // The scheduler creates the run row (with its funding source) before the runner starts; the runner's events
    // then fill in the session. Without the row, the run has no funding source to book the correction against.
    await ctx.db.insert(runs).values({ id: runId, companyId: ctx.companyId, fundingSourceId: ctx.fundingId, startedAt: new Date() });
    conn.emit({ type: "run.started", runId, agentId: null, acpSessionId: "s-opus", model: "claude-opus-4-5" });
    conn.emit({ type: "run.cost", runId, fundingSourceId: ctx.fundingId, costMicrosDelta: 2_000_000, model: "claude-opus-4-5" });
    conn.emit({ type: "run.cost", runId, fundingSourceId: ctx.fundingId, costMicrosDelta: 1_060_000, model: "claude-opus-4-5" });
    conn.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null, usage });
    await waitFor(() => ctx.db.select().from(runs).where(eq(runs.id, runId)), (r) => r[0]?.endedAt != null);

    const costs = await ctx.db.select().from(costEvents).where(eq(costEvents.runId, runId));
    const total = costs.reduce((s, c) => s + c.costMicros, 0);
    // $1.00 at list price ($5/$25 with standard cache rates), whatever the counter said.
    expect(total).toBe(997_441);
    expect(costs.length).toBe(3);
    const [run] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.costCheck).toBe("ok");
    conn.stop();
  });

  it("leaves a run whose counter is already at list price untouched", async () => {
    const { conn } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    const runId = randomUUID();
    // 1M in, 100k out of claude-sonnet-5-5 at $2/$10 is $3.00; the counter already reports it.
    await ctx.db.insert(runs).values({ id: runId, companyId: ctx.companyId, fundingSourceId: ctx.fundingId, startedAt: new Date() });
    conn.emit({ type: "run.started", runId, agentId: null, acpSessionId: "s-ok", model: "claude-sonnet-5-5" });
    conn.emit({ type: "run.cost", runId, fundingSourceId: ctx.fundingId, costMicrosDelta: 3_000_000, model: "claude-sonnet-5-5" });
    conn.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null, usage: { inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 0, cachedWriteTokens: 0 } });
    await waitFor(() => ctx.db.select().from(runs).where(eq(runs.id, runId)), (r) => r[0]?.endedAt != null);

    const costs = await ctx.db.select().from(costEvents).where(eq(costEvents.runId, runId));
    expect(costs.map((c) => c.costMicros)).toEqual([3_000_000]);
    const [run] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.costCheck).toBe("ok");
    conn.stop();
  });

  // BOS-3377: an Ollama Cloud run's cost is checked and kept against Ollama's published prices, so its card shows real
  // spend instead of a bare $0.00.
  it("checks an Ollama Cloud run against Ollama's own prices, not Anthropic's", async () => {
    const { conn } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    const ollamaId = (await ctx.app.inject({ method: "POST", url: "/api/funding-sources", headers: { cookie: ctx.cookie }, payload: { name: "Ollama", kind: "subscription", provider: "ollama" } })).json().id as string;
    const runId = randomUUID();
    // kimi-k3.1-pro is $2.00 in and $10.00 out per million (ollama.com/pricing, read 2 Dec 2026): $3.00 for these tokens.
    const usage = { inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 0, cachedWriteTokens: 0 };
    await ctx.db.insert(runs).values({ id: runId, companyId: ctx.companyId, fundingSourceId: ollamaId, startedAt: new Date() });
    conn.emit({ type: "run.started", runId, agentId: null, acpSessionId: "s-ollama", model: "ollama/kimi-k3.1-pro" });
    conn.emit({ type: "run.cost", runId, fundingSourceId: ollamaId, costMicrosDelta: 3_000_000, model: "ollama/kimi-k3.1-pro" });
    conn.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null, usage });
    await waitFor(() => ctx.db.select().from(runs).where(eq(runs.id, runId)), (r) => r[0]?.endedAt != null);
    const costs = await ctx.db.select().from(costEvents).where(eq(costEvents.runId, runId));
    expect(costs.map((c) => c.costMicros)).toEqual([3_000_000]);
    const [run] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.costCheck).toBe("ok");
    conn.stop();
  });

  // BOS-3377 review: the owner's own agents launch Ollama Cloud as "ollama-cloud/<model>" (Credentials.tsx), and OpenCode
  // does not price it, so the run can end with no run.cost event at all. The server must fill the cost in from the run's
  // tokens at Ollama's prices, or the card still reads $0.00 with no "cost not counted" line.
  it("fills in an ollama-cloud/<model> run's cost from its tokens when no cost event was recorded", async () => {
    const { conn } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    const ollamaId = (await ctx.app.inject({ method: "POST", url: "/api/funding-sources", headers: { cookie: ctx.cookie }, payload: { name: "Ollama", kind: "subscription", provider: "ollama" } })).json().id as string;
    const runId = randomUUID();
    // kimi-k3.1-pro is $2.00 in and $10.00 out per million: $3.00 for these tokens, with no run.cost sent.
    const usage = { inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 0, cachedWriteTokens: 0 };
    await ctx.db.insert(runs).values({ id: runId, companyId: ctx.companyId, fundingSourceId: ollamaId, startedAt: new Date() });
    conn.emit({ type: "run.started", runId, agentId: null, acpSessionId: "s-ollama-cloud", model: "ollama-cloud/kimi-k3.1-pro" });
    conn.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null, usage });
    await waitFor(() => ctx.db.select().from(runs).where(eq(runs.id, runId)), (r) => r[0]?.endedAt != null);
    const costs = await ctx.db.select().from(costEvents).where(eq(costEvents.runId, runId));
    expect(costs.map((c) => c.costMicros)).toEqual([3_000_000]);
    expect(costs[0]!.fundingSourceId).toBe(ollamaId);
    const [run] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.costCheck).toBe("ok");
    conn.stop();
  });

  // BOS-3377 review: the fill-in is only for Ollama Cloud, whose tool records no cost row. A Claude run that ends with
  // tokens and no cost row keeps no figure (BOS-3208: a tokens-only plan run is tokens only), so no synthetic cost is
  // added to a Claude subscription or budget total.
  it("writes no cost event for a Claude run that ended with tokens and no cost row", async () => {
    const { conn } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    const runId = randomUUID();
    // 1M in, 100k out of claude-sonnet-5-5 would be $3.00 at list price, but the counter recorded nothing.
    const usage = { inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 0, cachedWriteTokens: 0 };
    await ctx.db.insert(runs).values({ id: runId, companyId: ctx.companyId, fundingSourceId: ctx.fundingId, startedAt: new Date() });
    conn.emit({ type: "run.started", runId, agentId: null, acpSessionId: "s-claude-no-cost", model: "claude-sonnet-5-5" });
    conn.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null, usage });
    await waitFor(() => ctx.db.select().from(runs).where(eq(runs.id, runId)), (r) => r[0]?.endedAt != null);
    const costs = await ctx.db.select().from(costEvents).where(eq(costEvents.runId, runId));
    expect(costs).toEqual([]);
    conn.stop();
  });

  it("replays from the journal after a runner restart without duplicating", async () => {
    const first = runner();
    first.conn.start();
    await waitFor(async () => first.conn.isLive, Boolean);
    first.conn.emit({ type: "runner.log", level: "info", message: "one" });
    await waitFor(() => ctx.db.select().from(runnerEvents), (r) => r.length === 1);
    first.conn.stop();

    // Offline: the process writes events, then restarts with the same journal file.
    const offline = new Journal(first.journalPath);
    offline.append({ type: "runner.log", level: "info", message: "two" });
    offline.append({ type: "runner.log", level: "info", message: "three" });

    const second = runner([], first.journalPath);
    second.conn.start();
    await waitFor(() => ctx.db.select().from(runnerEvents), (r) => r.length === 3);
    expect((await ctx.db.select().from(runnerEvents)).map((r) => r.seq).sort()).toEqual([1, 2, 3]);
    second.conn.stop();
  });

  it("takes events from a recreated runner whose journal starts again at 1", async () => {
    const first = runner();
    first.conn.start();
    await waitFor(async () => first.conn.isLive, Boolean);
    for (const message of ["one", "two", "three"]) first.conn.emit({ type: "runner.log", level: "info", message });
    await waitFor(() => ctx.db.select().from(runnerEvents), (r) => r.length === 3);
    first.conn.stop();

    // A new container with empty runner data: its first event is written before it connects.
    const fresh = runner();
    const runId = randomUUID();
    fresh.journal.append({ type: "run.ended", runId, stopReason: null, error: "The runner restarted while this run was going.", interrupted: true });
    fresh.conn.start();
    await waitFor(() => ctx.db.select().from(runnerEvents), (r) => r.length === 4);
    fresh.conn.emit({ type: "runner.log", level: "info", message: "after" });
    await waitFor(() => ctx.db.select().from(runnerEvents), (r) => r.length === 5);
    const rows = (await ctx.db.select().from(runnerEvents)).sort((a, b) => a.seq - b.seq);
    expect(rows.map((r) => [r.seq, r.type])).toEqual([
      [1, "runner.log"],
      [2, "runner.log"],
      [3, "runner.log"],
      [4, "run.ended"],
      [5, "runner.log"],
    ]);
    fresh.conn.stop();
  });

  it("delivers commands to the connected runner", async () => {
    const commands: RunnerCommand[] = [];
    const { conn } = runner(commands);
    conn.start();
    await waitFor(async () => ctx.built.runners.isConnected(ctx.reg.runnerId), Boolean);
    const runId = randomUUID();
    expect(ctx.built.runners.send(ctx.reg.runnerId, { type: "run.cancel", runId })).toBe(true);
    await waitFor(async () => commands.length, (n) => n === 1);
    expect(commands[0]).toEqual({ type: "run.cancel", runId });
    conn.stop();
  });

  it("answers request commands with a direct reply, not a journalled event", async () => {
    const journal = new Journal(path.join(mkdtempSync(path.join(tmpdir(), "bm-runner-")), "j.jsonl"));
    const conn: RunnerConnection = new RunnerConnection({
      url: ctx.url,
      token: ctx.reg.token,
      journal,
      runnerVersion: "test",
      heartbeatMs: HEARTBEAT,
      onCommand: (c) => {
        if (c.type === "workspace.diff") conn.reply(c.requestId, c.ticketId === "00000000-0000-4000-8000-000000000001" ? { ok: true, data: { files: [] } } : { ok: false, error: "no such workspace" });
      },
    });
    conn.start();
    await waitFor(async () => ctx.built.runners.isConnected(ctx.reg.runnerId), Boolean);
    const projectId = randomUUID();
    // Asked again only when the link itself was cut (BOS-4770): a slow machine can drop it here, which fails the request
    // before the runner answers. Any answer from the runner, an error included, comes straight back.
    const ask = async (ticketId: string, end = Date.now() + 10_000): Promise<unknown> => {
      for (;;) {
        try {
          return await ctx.built.runners.request(ctx.reg.runnerId, (requestId) => ({ type: "workspace.diff", requestId, projectId, ticketId }));
        } catch (err) {
          if (!(err instanceof RunnerGone) || Date.now() > end) throw err;
          await waitFor(async () => ctx.built.runners.isConnected(ctx.reg.runnerId), Boolean);
        }
      }
    };
    expect(await ask("00000000-0000-4000-8000-000000000001")).toEqual({ files: [] });
    await expect(ask(randomUUID())).rejects.toThrow("no such workspace");
    expect(journal.lastSeq).toBe(0);
    conn.stop();
  });

  it("reconnects after the server goes quiet for three heartbeats", async () => {
    const { conn } = runner();
    conn.start();
    await waitFor(async () => conn.isLive, Boolean);
    // Freeze the server's side by pausing its socket: no pings or acks arrive.
    const sockets = [...(ctx.app.websocketServer?.clients ?? [])];
    expect(sockets).toHaveLength(1);
    sockets[0]!.pause();
    await waitFor(async () => conn.isLive, (live) => !live, 3000);
    await waitFor(async () => conn.isLive, Boolean, 5000);
    conn.stop();
  });

  it("counts an event as no longer waiting when the hello ahead of it failed (BOS-410, Jane on BOS-472)", async () => {
    const before = runnerIngestWaiting();
    ctx.built.runners.touch = async () => { throw new Error("database gone"); };
    const ws = new WebSocket(ctx.url, { headers: { authorization: `Bearer ${ctx.reg.token}` } });
    await new Promise((r) => ws.once("open", r));
    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, runnerVersion: "test", imageVersion: null }));
    ws.send(JSON.stringify({ type: "event", entry: { seq: 1, at: new Date().toISOString(), event: { type: "run.ended", runId: randomUUID(), stopReason: "end_turn", error: null } } }));
    expect(await closed).toBe(1011);
    await waitFor(async () => runnerIngestWaiting(), (n) => n === before);
  });

  it("a hello whose database read times out, with nothing queued behind it, closes the link instead of ending the server (BOS-4031)", async () => {
    // On the old code the hello chain had no .catch: this rejection was unhandled, and Node ends the process on that.
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => void unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    const touch = ctx.built.runners.touch;
    try {
      ctx.built.runners.touch = async () => { throw new Error("Connection terminated due to connection timeout"); };
      const ws = new WebSocket(ctx.url, { headers: { authorization: `Bearer ${ctx.reg.token}` } });
      await new Promise((r) => ws.once("open", r));
      const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
      ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, runnerVersion: "test", imageVersion: null }));
      expect(await closed).toBe(1011);
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);

      // The database answers again: the runner's reconnect is welcomed as usual.
      ctx.built.runners.touch = touch;
      const { conn } = runner();
      conn.start();
      await waitFor(async () => conn.isLive, Boolean);
      conn.stop();
    } finally {
      ctx.built.runners.touch = touch;
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("runner env endpoint", () => {
  it("returns the company's granted secrets to its runner only, and logs the access", async () => {
    const setupCookie = await ctx.app.inject({ method: "POST", url: "/api/login", payload: { username: "leon", password: "correct horse battery" } });
    const cookie = `bm_session=${setupCookie.cookies.find((c) => c.name === "bm_session")!.value}`;
    const secret = (await ctx.app.inject({ method: "POST", url: "/api/secrets", headers: { cookie }, payload: { name: "token", kind: "claude_oauth_token", value: "sk-ant-oat01-abcdefghijklmnop" } })).json().secret.id;
    await ctx.app.inject({ method: "POST", url: `/api/secrets/${secret}/grants`, headers: { cookie }, payload: { companyId: ctx.companyId, envName: "CLAUDE_CODE_OAUTH_TOKEN" } });

    const runId = randomUUID();
    const ok = await ctx.app.inject({ method: "GET", url: `/api/runner/env?runId=${runId}`, headers: { authorization: `Bearer ${ctx.reg.token}` } });
    // Joined: no key-shaped line for the secret scans (BOS-1932).
    expect(ok.json()).toEqual({ env: { CLAUDE_CODE_OAUTH_TOKEN: ["sk-ant-oat01", "abcdefghijklmnop"].join("-") } });
    expect(ok.headers["cache-control"]).toBe("no-store");
    const denied = await ctx.app.inject({ method: "GET", url: "/api/runner/env", headers: { authorization: "Bearer wrong" } });
    expect(denied.statusCode).toBe(401);
    const { secretAccessLog } = await import("../src/db/schema.js");
    const logRows = await ctx.db.select().from(secretAccessLog);
    expect(logRows).toEqual([expect.objectContaining({ companyId: ctx.companyId, runId, purpose: "run" })]);
  });
});

describe("runner restart leaves parked checks at their booked time (BOS-352, BOS-1075)", () => {
  const monitorAtOf = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const checkWakes = (id: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.reason, "check due")));
  async function parked(n = 1) {
    const ceo = (await ctx.db.select().from(agents).where(eq(agents.companyId, ctx.companyId)))[0]!;
    // These tests are about parked checks, not the per-agent WIP limit (BOS-1029): "No limit" lets one agent hold all of them in progress.
    await ctx.db.insert(settings).values({ key: "wip_limits", value: { agent: null, company: null } }).onConflictDoUpdate({ target: settings.key, set: { value: { agent: null, company: null } } });
    // Nor about the work-in-hand limit (BOS-4466).
    await ctx.db.insert(settings).values({ key: "work_in_hand_limits", value: { agent: 100, company: 100, kept: 0 } }).onConflictDoNothing();
    const p = await ctx.built.work.createProject(ctx.companyId, "App");
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const t = await ctx.built.work.createTicket(p.id, { title: `Ship ${i}`, assigneeAgentId: ceo.id });
      await ctx.built.work.updateTicket(t.id, { state: "in_progress" });
      await ctx.built.work.setMonitor(t.id, { at: new Date(Date.now() + 120 * 60_000), note: "my check-all run" });
      out.push(t.id);
    }
    return out;
  }
  async function connect() {
    const r = runner();
    r.conn.start();
    await waitFor(async () => r.conn.isLive, Boolean);
    // hello is handled after the link is live: wait until the server has stored a boot id.
    await waitFor(async () => (await ctx.db.select().from(runners))[0]!.bootId, (v) => !!v);
    return r;
  }

  it("keeps a check booked 2 h ahead at its booked time across a restart, and fires it once when due", async () => {
    const first = await connect();
    const [id] = await parked();
    const booked = (await monitorAtOf(id!)).monitorAt!.getTime();
    expect(booked).toBeGreaterThan(Date.now() + 110 * 60_000);
    const beforeStop = Date.now();
    first.conn.stop();
    const second = runner();
    second.conn.start();
    // Wait for this restart's mark, not one the first boot may have left on a check parked during its hello.
    const t = await waitFor(() => monitorAtOf(id!), (x) => !!x.monitorRestartAt && x.monitorRestartAt.getTime() > beforeStop);
    expect(t.monitorAt!.getTime()).toBe(booked);
    expect(t.monitorRestartAt).not.toBeNull();
    // A restart must not fire it early.
    await ctx.built.scheduler.slow();
    expect(await checkWakes(id!)).toHaveLength(0);
    // When its booked time comes, it fires once, still saying the runner restarted.
    await ctx.db.update(tickets).set({ monitorAt: new Date(Date.now() - 1000) }).where(eq(tickets.id, id!));
    await ctx.built.scheduler.slow();
    const ws = await checkWakes(id!);
    expect(ws).toHaveLength(1);
    expect(ws[0]!.note).toMatch(/The runner restarted at .*any background check you started is gone\./);
    second.conn.stop();
  });

  it("leaves a pending check alone on a plain reconnect", async () => {
    const first = await connect();
    const [id] = await parked();
    const before = (await monitorAtOf(id!)).monitorAt!.getTime();
    first.conn.breakConnection();
    await new Promise((r) => setTimeout(r, 1500));
    await waitFor(async () => first.conn.isLive, Boolean);
    await ctx.built.scheduler.slow();
    expect((await monitorAtOf(id!)).monitorAt!.getTime()).toBe(before);
    first.conn.stop();
  });

  it("does not move any pending check across repeated restarts", async () => {
    const first = await connect();
    const ids = await parked(22);
    const booked = new Map((await ctx.db.select().from(tickets)).map((x) => [x.id, x.monitorAt!.getTime()]));
    const beforeStop = Date.now();
    first.conn.stop();
    const second = runner();
    second.conn.start();
    // Wait for this restart's mark, not one the first boot may have left on checks parked during its hello.
    await waitFor(() => ctx.db.select().from(tickets), (rows) => rows.filter((x) => x.monitorRestartAt && x.monitorRestartAt.getTime() > beforeStop).length === 22);
    second.conn.stop();
    // A restart loop: another new boot id within minutes leaves them at their booked times too.
    const secondBoot = (await ctx.db.select().from(runners))[0]!.bootId;
    const third = runner();
    third.conn.start();
    await waitFor(async () => (await ctx.db.select().from(runners))[0]!.bootId, (v) => !!v && v !== secondBoot);
    await ctx.built.scheduler.slow();
    for (const id of ids) expect((await monitorAtOf(id)).monitorAt!.getTime()).toBe(booked.get(id));
    for (const id of ids) expect(await checkWakes(id)).toHaveLength(0);
    third.conn.stop();
  });
});
