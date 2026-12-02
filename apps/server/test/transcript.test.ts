import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, costEvents, runnerEvents, runners, runs } from "../src/db/schema.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const get = (url: string) => built.app.inject({ method: "GET", url, headers: { cookie } });
  const { company, ceo } = (await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "App Co" } })).json();
  const reg = (await built.app.inject({ method: "POST", url: `/api/companies/${company.id}/runner`, headers: { cookie } })).json();
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runner!, { seq: ++seq, at: new Date().toISOString(), event });
  return { ...built, db, get, company, ceo, emit, cookie };
}

describe("run transcripts (R43)", () => {
  it("pages through one run's events, leaving out other runs and cost records", async () => {
    const c = await setup();
    const runId = randomUUID();
    const other = randomUUID();
    await c.emit({ type: "run.started", runId, agentId: c.ceo.id, acpSessionId: "s1", model: "opus" });
    await c.emit({ type: "run.started", runId: other, agentId: c.ceo.id, acpSessionId: "s2", model: null });
    for (let i = 0; i < 5; i++) await c.emit({ type: "run.update", runId, update: { kind: "tool_call", title: `step ${i}`, toolKind: "execute", status: "completed" } });
    await c.emit({ type: "run.cost", runId, fundingSourceId: randomUUID(), costMicrosDelta: 0, model: null });
    await c.emit({ type: "run.update", runId, update: { kind: "agent_message", text: "Done." } });
    await c.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null });

    const first = (await c.get(`/api/runs/${runId}/transcript?limit=4`)).json();
    expect(first.run).toMatchObject({ id: runId, agent: "CEO", model: "opus", outcome: "end_turn" });
    expect(first.items.map((i: { type: string }) => i.type)).toEqual(["run.started", "run.update", "run.update", "run.update"]);
    expect(first.more).toBe(true);
    const rest = (await c.get(`/api/runs/${runId}/transcript?after=${first.next}`)).json();
    expect(rest.items.map((i: { event: { update?: { title?: string; text?: string } } }) => i.event.update?.title ?? i.event.update?.text ?? null)).toEqual(["step 3", "step 4", "Done.", null]);
    expect(rest.more).toBe(false);
    expect((await c.get(`/api/runs/${randomUUID()}/transcript`)).statusCode).toBe(404);
  });

  it("reads one run's cost records (run.cost deltas and run.ended usage), leaving out other runs (BOS-3290)", async () => {
    const c = await setup();
    const fs = (await c.app.inject({ method: "POST", url: "/api/funding-sources", headers: { cookie: c.cookie }, payload: { name: "API", kind: "api_payg", provider: "anthropic" } })).json();
    const runId = randomUUID();
    const other = randomUUID();
    await c.emit({ type: "run.started", runId, agentId: c.ceo.id, acpSessionId: "s1", model: "claude-opus-4-5" });
    await c.emit({ type: "run.cost", runId, fundingSourceId: fs.id, costMicrosDelta: 120_000, model: "claude-opus-4-5" });
    await c.emit({ type: "run.update", runId, update: { kind: "agent_message", text: "working" } });
    await c.emit({ type: "run.cost", runId, fundingSourceId: fs.id, costMicrosDelta: 80_000, model: "claude-opus-4-5" });
    // Another run's cost, which must not appear.
    await c.emit({ type: "run.started", runId: other, agentId: c.ceo.id, acpSessionId: "s2", model: null });
    await c.emit({ type: "run.cost", runId: other, fundingSourceId: fs.id, costMicrosDelta: 999_000, model: "opus" });
    await c.emit({ type: "run.ended", runId, stopReason: "end_turn", error: null, usage: { inputTokens: 41_000, outputTokens: 3_000, cachedReadTokens: 1_200_000, cachedWriteTokens: 80_000 } });

    const got = (await c.get(`/api/runs/${runId}/cost-events`)).json();
    expect(got.run).toMatchObject({ id: runId, model: "claude-opus-4-5", inputTokens: 41_000, outputTokens: 3_000, cachedReadTokens: 1_200_000, cachedWriteTokens: 80_000 });
    expect(got.items.map((i: { type: string }) => i.type)).toEqual(["run.cost", "run.cost", "run.ended"]);
    expect(got.items.map((i: { event: { costMicrosDelta?: number } }) => i.event.costMicrosDelta ?? null)).toEqual([120_000, 80_000, null]);
    expect(got.items.at(-1).event.usage).toMatchObject({ inputTokens: 41_000, outputTokens: 3_000 });
    expect((await c.get(`/api/runs/${randomUUID()}/cost-events`)).statusCode).toBe(404);
  });

  it("finds a run's cost rows however the stored runId is written, and no other run's (BOS-3313)", async () => {
    const c = await setup();
    const fs = (await c.app.inject({ method: "POST", url: "/api/funding-sources", headers: { cookie: c.cookie }, payload: { name: "API", kind: "api_payg", provider: "anthropic" } })).json();
    const runId = randomUUID();
    await c.emit({ type: "run.started", runId, agentId: c.ceo.id, acpSessionId: "s1", model: "claude-opus-4-5" });
    await c.emit({ type: "run.cost", runId, fundingSourceId: fs.id, costMicrosDelta: 120_000, model: "claude-opus-4-5" });
    // Rows stored by an older server or a re-sent batch, with the run's id written another way. Each is this run's,
    // and each must be found: a plain `payload->>'runId' = runId` misses the upper-case and hex-only forms.
    const runner = (await c.db.select().from(runners).limit(1))[0]!;
    await c.db.insert(runnerEvents).values([
      { runnerId: runner.id, seq: 9_999, type: "run.cost", payload: { type: "run.cost", runId: `${runId.toUpperCase()}`, fundingSourceId: fs.id, costMicrosDelta: 5_000, model: "claude-opus-4-5" }, occurredAt: new Date() },
      { runnerId: runner.id, seq: 10_000, type: "run.cost", payload: { type: "run.cost", runId: `${runId.replace(/-/g, "")}`, fundingSourceId: fs.id, costMicrosDelta: 6_000, model: "claude-opus-4-5" }, occurredAt: new Date() },
      // Another run whose hex merely ends in this run's hex: it must not be pulled in.
      { runnerId: runner.id, seq: 10_001, type: "run.cost", payload: { type: "run.cost", runId: `ffffffff-${runId}`, fundingSourceId: fs.id, costMicrosDelta: 777_000, model: "claude-opus-4-5" }, occurredAt: new Date() },
    ]);

    const got = (await c.get(`/api/runs/${runId}/cost-events`)).json();
    expect(got.items.map((i: { event: { runId?: string; costMicrosDelta?: number } }) => [i.event.runId, i.event.costMicrosDelta])).toEqual([
      [runId, 120_000],
      [runId.toUpperCase(), 5_000],
      [runId.replace(/-/g, ""), 6_000],
    ]);
    expect((await c.get(`/api/runs/${randomUUID()}/cost-events`)).statusCode).toBe(404);
  });

  it("says when a run's cost event could not be recorded, so a short per-turn list has a reason (BOS-3313)", async () => {
    const c = await setup();
    const runId = randomUUID();
    await c.emit({ type: "run.started", runId, agentId: c.ceo.id, acpSessionId: "s1", model: "claude-opus-4-5" });
    // A run.cost whose apply fails for good (its funding source is gone) is kept and acked, and its cost is lost.
    await c.runners.ingest((await c.db.select().from(runners).limit(1))[0]!, {
      seq: 9_001,
      at: new Date().toISOString(),
      event: { type: "run.cost", runId, fundingSourceId: randomUUID(), costMicrosDelta: 7_000, model: "claude-opus-4-5" } as never,
    });

    const got = (await c.get(`/api/runs/${runId}/cost-events`)).json();
    // This file's setup gives every minted run id a live row, so the list is not asserted empty here; the point is
    // that the lost event is named.
    expect(got.lostEvents).toEqual([{ type: "run.cost", seq: 9_001 }]);
  });

  it("lists finished runs newest first with their cost", async () => {
    const c = await setup();
    const fs = (await c.app.inject({ method: "POST", url: "/api/funding-sources", headers: { cookie: c.cookie }, payload: { name: "API", kind: "api_payg", provider: "anthropic" } })).json();
    const older = randomUUID();
    const newer = randomUUID();
    await c.db.insert(runs).values([
      { id: older, companyId: c.company.id, agentId: c.ceo.id, endedAt: new Date(Date.now() - 60_000), outcome: "end_turn" },
      { id: newer, companyId: c.company.id, agentId: c.ceo.id, endedAt: new Date(), outcome: "error: boom" },
      { id: randomUUID(), companyId: c.company.id, agentId: c.ceo.id },
    ]);
    await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, runId: older, costMicros: 412_000 });
    const list = (await c.get("/api/runs/recent")).json();
    expect(list.map((r: { id: string; costMicros: number; agent: string }) => [r.id, r.costMicros, r.agent])).toEqual([
      [newer, 0, "CEO"],
      [older, 412_000, "CEO"],
    ]);
  });

  it("returns the run's model, four token counts and summed cost for the Run page header (BOS-2367)", async () => {
    const c = await setup();
    const fs = (await c.app.inject({ method: "POST", url: "/api/funding-sources", headers: { cookie: c.cookie }, payload: { name: "API", kind: "api_payg", provider: "anthropic" } })).json();
    const id = randomUUID();
    const bare = randomUUID();
    await c.db.insert(runs).values([
      { id, companyId: c.company.id, agentId: c.ceo.id, model: "opus", inputTokens: 41_000, outputTokens: 3_000, cachedReadTokens: 1_200_000, cachedWriteTokens: 80_000 },
      { id: bare, companyId: c.company.id, agentId: c.ceo.id },
    ]);
    await c.db.insert(costEvents).values([
      { fundingSourceId: fs.id, companyId: c.company.id, runId: id, costMicros: 300_000 },
      { fundingSourceId: fs.id, companyId: c.company.id, runId: id, costMicros: 120_000 },
    ]);
    expect((await c.get(`/api/runs/${id}/transcript`)).json().run).toMatchObject({ model: "opus", inputTokens: 41_000, outputTokens: 3_000, cachedReadTokens: 1_200_000, cachedWriteTokens: 80_000, costMicros: 420_000 });
    // No figures reported: null, so the page can say "not reported" rather than 0.
    expect((await c.get(`/api/runs/${bare}/transcript`)).json().run).toMatchObject({ inputTokens: null, outputTokens: null, cachedReadTokens: null, cachedWriteTokens: null });
  });

  it("filters finished runs by agent and result, and pages older ones with before", async () => {
    const c = await setup();
    const [other] = await c.db.insert(agents).values({ companyId: c.company.id, name: "Helper", role: "worker", agentKind: "claude" }).returning();
    const t = (n: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, 0) - n * 60_000);
    const ids = { ok: randomUUID(), bad: randomUUID(), int: randomUUID(), otherBad: randomUUID(), stopped: randomUUID() };
    await c.db.insert(runs).values([
      { id: ids.ok, companyId: c.company.id, agentId: c.ceo.id, endedAt: t(1), outcome: "end_turn" },
      { id: ids.bad, companyId: c.company.id, agentId: c.ceo.id, endedAt: t(2), outcome: "error: boom" },
      { id: ids.int, companyId: c.company.id, agentId: c.ceo.id, endedAt: t(3), outcome: "interrupted" },
      { id: ids.otherBad, companyId: c.company.id, agentId: other!.id, endedAt: t(4), outcome: "error: x" },
      { id: ids.stopped, companyId: c.company.id, agentId: c.ceo.id, endedAt: t(5), outcome: "cancelled" },
    ]);
    const idsOf = async (q: string) => ((await c.get(`/api/runs/recent?${q}`)).json() as Array<{ id: string }>).map((r) => r.id);
    expect(await idsOf("result=failed")).toEqual([ids.bad, ids.otherBad]);
    expect(await idsOf("result=interrupted")).toEqual([ids.int]);
    expect(await idsOf("result=finished")).toEqual([ids.ok]);
    expect(await idsOf(`agentId=${c.ceo.id}&result=failed`)).toEqual([ids.bad]);
    expect(await idsOf(`before=${encodeURIComponent(t(2).toISOString())}`)).toEqual([ids.int, ids.otherBad, ids.stopped]);
    expect((await c.get("/api/runs/recent?result=bogus")).statusCode).toBe(400);
  });
});
