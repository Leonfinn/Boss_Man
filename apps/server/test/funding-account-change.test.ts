// BOS-4729: after a funding source's key or provider changes, no reading saved from the old account may be shown on
// the card or used by the quota hold. Synthetic's saved quota readings, hold samples, warnings, window history,
// failure backoff, used-up hold and owner-notified flags all belong to the old account; so do Ollama's/OpenRouter's
// usage readings and late events from runs started on the old account. These tests fail on the old code.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, deployTargets, fundingQuotaHolds, fundingSources, fundingWindowSummaries, providerQuotaReadings, providerQuotaWarnings, providerUsageReadings, quotaSamples } from "../src/db/schema.js";
import { endUsedUpOnCleanRun, recordUsedUp } from "../src/services/account-used-up.js";

const QUOTA_URL = "https://api.synthetic.new/v2/quotas";
const weekly = (usedPercent: number) => {
  const renewsAt = new Date(Date.now() + 6 * 3_600_000).toISOString();
  return {
    subscription: { limit: 500, requests: 0, renewsAt },
    planWeeklyLimit: { nextRegenAt: renewsAt, percentRemaining: 100 - usedPercent, nextRegenPercent: 2 },
  };
};
const limitSamples = (utilization: number, resetsAt: Date) => [{ provider: "anthropic" as const, window: "seven_day", utilization, resetsAt, status: null, overageInUse: false }];
const oldHold = () => ({
  usedUpUntil: new Date(Date.now() + 4 * 86_400_000),
  usedUpSince: new Date(Date.now() - 3_600_000),
  usedUpResetKnown: true,
  usedUpWindow: "the weekly limit",
  quotaHeldNotified: true,
  quotaOverageNotified: true,
});

type Answer = { used: number; fail?: boolean; gate?: () => Promise<void> };
type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const answers: Record<string, Answer> = {};
  const clock = { at: new Date() };
  const now = () => new Date(clock.at);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    calls.push({ url, authorization });
    if (url !== QUOTA_URL) return new Response("{}", { status: 404 });
    const key = authorization?.replace(/^Bearer /, "") ?? "";
    const a = answers[key];
    if (!a) return new Response(JSON.stringify({ error: "unauthorised" }), { status: 401 });
    if (a.gate) await a.gate();
    if (a.fail) return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
    return new Response(JSON.stringify(weekly(a.used)), { status: 200 });
  }) as typeof globalThis.fetch;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, fetch, now });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { ...built, db, close, req, calls, answers, clock, advance: (ms: number) => (clock.at = new Date(clock.at.getTime() + ms)) };
}

const statusOf = (c: Ctx, id: string) => c.req("GET", `/api/funding-sources/${id}/status`).then((r) => r.json());
const rowsFor = {
  readings: (c: Ctx, id: string) => c.db.select().from(providerQuotaReadings).where(eq(providerQuotaReadings.fundingSourceId, id)),
  warnings: (c: Ctx, id: string) => c.db.select().from(providerQuotaWarnings).where(eq(providerQuotaWarnings.fundingSourceId, id)),
  samples: (c: Ctx, id: string) => c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, id)),
  summaries: (c: Ctx, id: string) => c.db.select().from(fundingWindowSummaries).where(eq(fundingWindowSummaries.fundingSourceId, id)),
  holds: (c: Ctx, id: string) => c.db.select().from(fundingQuotaHolds).where(eq(fundingQuotaHolds.fundingSourceId, id)),
  source: (c: Ctx, id: string) => c.db.select().from(fundingSources).where(eq(fundingSources.id, id)),
};

async function secret(c: Ctx, name: string, value: string) {
  return (await c.req("POST", "/api/secrets", { name, kind: "generic", value })).json().secret as { id: string };
}

async function company(c: Ctx, name: string) {
  return (await c.req("POST", "/api/companies", { name })).json().company as { id: string };
}

const grant = (c: Ctx, secretId: string, companyId: string, envName: string, deployTargetId?: string) =>
  c.req("POST", `/api/secrets/${secretId}/grants`, { companyId, envName, ...(deployTargetId ? { deployTargetId } : {}) });

async function seedOldAccount(c: Ctx, sourceId: string, at: Date) {
  const resetsAt = new Date(at.getTime() + 3_600_000);
  await c.db.insert(providerUsageReadings).values({ fundingSourceId: sourceId, scope: "key", usedMicros: 500, takenAt: at });
  await c.db.insert(fundingWindowSummaries).values({ fundingSourceId: sourceId, window: "seven_day", resetsAt, peakUtilization: 0.5 });
  await c.db.insert(quotaSamples).values({ fundingSourceId: sourceId, window: "seven_day", utilization: 0.5, resetsAt });
  await c.db.insert(fundingQuotaHolds).values({ fundingSourceId: sourceId, window: "seven_day" });
  await c.db.update(fundingSources).set({ ...oldHold(), accountChangedAt: null }).where(eq(fundingSources.id, sourceId));
}

async function expectOldAccountCleared(c: Ctx, sourceId: string) {
  const [row] = await rowsFor.source(c, sourceId);
  expect(row).toMatchObject({
    usedUpUntil: null,
    usedUpSince: null,
    usedUpResetKnown: false,
    usedUpWindow: null,
    quotaHeldNotified: false,
    quotaOverageNotified: false,
  });
  expect(row!.accountChangedAt).not.toBeNull();
  expect(await c.db.select().from(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, sourceId))).toHaveLength(0);
  expect(await rowsFor.samples(c, sourceId)).toHaveLength(0);
  expect(await rowsFor.summaries(c, sourceId)).toHaveLength(0);
  expect(await rowsFor.holds(c, sourceId)).toHaveLength(0);
}

async function expectOldAccountKept(c: Ctx, sourceId: string) {
  const [row] = await rowsFor.source(c, sourceId);
  expect(row).toMatchObject({
    usedUpUntil: expect.any(Date),
    usedUpSince: expect.any(Date),
    usedUpResetKnown: true,
    usedUpWindow: "the weekly limit",
    quotaHeldNotified: true,
    quotaOverageNotified: true,
    accountChangedAt: null,
  });
  expect(await c.db.select().from(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, sourceId))).toHaveLength(1);
  expect(await rowsFor.samples(c, sourceId)).toHaveLength(1);
  expect(await rowsFor.summaries(c, sourceId)).toHaveLength(1);
  expect(await rowsFor.holds(c, sourceId)).toHaveLength(1);
}

async function idleOllamaSource(c: Ctx, idleDays = 8) {
  const a = await company(c, "App Co");
  const b = await company(c, "Other Co");
  const one = await secret(c, "Ollama key", "sk-ollama-one");
  const source = await c.req("POST", "/api/funding-sources", { name: "Ollama idle", kind: "subscription", provider: "ollama" }).then((r) => r.json() as { id: string });
  const granted = await grant(c, one.id, a.id, "OLLAMA_API_KEY");
  expect(granted.statusCode).toBe(201);
  await c.db.insert(costEvents).values({ fundingSourceId: source.id, companyId: a.id, costMicros: 1, occurredAt: new Date(c.clock.at) });
  await seedOldAccount(c, source.id, new Date(c.clock.at));
  if (idleDays) c.advance(idleDays * 86_400_000);
  return { a, b, one, source, grantId: granted.json().id as string };
}

describe("a funding source's account change drops the old account's readings (BOS-4729)", () => {
  it("clears Synthetic's quota readings, hold samples, warnings, window history, holds, backoff, used-up hold and notified flags on a key change", async () => {
    const c = (ctx = await setup());
    c.answers["sk-syn-one"] = { used: 96 };
    c.answers["sk-syn-two"] = { used: 12.3 };
    const one = await secret(c, "Synthetic one", "sk-syn-one");
    const two = await secret(c, "Synthetic two", "sk-syn-two");
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic", secretId: one.id }).then((r) => r.json() as { id: string });
    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 9600, limit: 10_000 });
    // Warnings belong to the old account too (96% used has passed 60%, 80% and 92%).
    await c.refreshSyntheticQuota();
    await c.db.insert(fundingQuotaHolds).values({ fundingSourceId: source.id, window: "synthetic_weekly" });
    await c.db.update(fundingSources).set(oldHold()).where(eq(fundingSources.id, source.id));
    expect(await rowsFor.readings(c, source.id)).toHaveLength(1);
    expect(await rowsFor.warnings(c, source.id)).toHaveLength(3);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(1);
    expect(await rowsFor.summaries(c, source.id)).toHaveLength(1);
    expect(await rowsFor.holds(c, source.id)).toHaveLength(1);

    // The old key starts failing after the cache, putting the source in its failure backoff on the old reading.
    c.answers["sk-syn-one"]!.fail = true;
    c.advance(6 * 60_000);
    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 9600 });
    const callsBefore = c.calls.length;
    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 9600 });
    expect(c.calls.length, "inside the old key's failed-call backoff").toBe(callsBefore);

    // Attach the second key: the old reading, backoff, used-up hold and flags are gone, so the new key is read at once.
    const patched = await c.req("PATCH", `/api/funding-sources/${source.id}`, { secretId: two.id });
    expect(patched.statusCode).toBe(200);
    const [cleared] = await rowsFor.source(c, source.id);
    expect(cleared, "old account's used-up hold and notified flags are cleared").toMatchObject({
      usedUpUntil: null,
      usedUpSince: null,
      usedUpResetKnown: false,
      usedUpWindow: null,
      quotaHeldNotified: false,
      quotaOverageNotified: false,
    });
    expect(cleared!.accountChangedAt).not.toBeNull();
    expect(await rowsFor.samples(c, source.id)).toHaveLength(0);

    const after = await statusOf(c, source.id);
    expect(after.providerQuota).toMatchObject({ used: 1230, limit: 10_000 });
    expect(c.calls.filter((x) => x.url === QUOTA_URL).map((x) => x.authorization)).toContain("Bearer sk-syn-two");

    const readings = await rowsFor.readings(c, source.id);
    expect(readings).toHaveLength(1);
    expect(readings[0]!.used).toBe(1230);
    expect(await rowsFor.warnings(c, source.id), "old account's warnings are gone").toHaveLength(0);
    const samples = await rowsFor.samples(c, source.id);
    expect(samples, "only the new account's hold sample remains").toHaveLength(1);
    expect(samples[0]!.utilization).toBeCloseTo(0.123, 5);
    const summaries = await rowsFor.summaries(c, source.id);
    expect(summaries, "only the new account's window history remains").toHaveLength(1);
    expect(summaries[0]!.peakUtilization).toBeCloseTo(0.123, 5);
    expect(await rowsFor.holds(c, source.id), "old account's hold record is gone").toHaveLength(0);
  });

  it("clears the old account's readings and samples when the provider changes, including a move to Google", async () => {
    const c = (ctx = await setup());
    c.answers["sk-syn-one"] = { used: 96 };
    const one = await secret(c, "Synthetic one", "sk-syn-one");
    const first = await c.req("POST", "/api/funding-sources", { name: "Synthetic moved", kind: "subscription", provider: "synthetic", secretId: one.id }).then((r) => r.json() as { id: string });
    await statusOf(c, first.id);
    expect(await rowsFor.samples(c, first.id)).toHaveLength(1);
    const moved = await c.req("PATCH", `/api/funding-sources/${first.id}`, { provider: "ollama" });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().secretId).toBeNull();
    expect(await rowsFor.readings(c, first.id)).toHaveLength(0);
    expect(await rowsFor.samples(c, first.id)).toHaveLength(0);
    expect(await rowsFor.summaries(c, first.id)).toHaveLength(0);

    // A move to Google saves through saveGoogle's lock path, which must clear the old account's readings as well.
    const second = await c.req("POST", "/api/funding-sources", { name: "Synthetic to Google", kind: "subscription", provider: "synthetic", secretId: one.id }).then((r) => r.json() as { id: string });
    await statusOf(c, second.id);
    expect(await rowsFor.samples(c, second.id)).toHaveLength(1);
    const google = await c.req("PATCH", `/api/funding-sources/${second.id}`, { provider: "google" });
    expect(google.statusCode).toBe(200);
    expect(google.json().secretId).toBeNull();
    expect(await rowsFor.readings(c, second.id)).toHaveLength(0);
    expect(await rowsFor.samples(c, second.id)).toHaveLength(0);
    expect(await rowsFor.summaries(c, second.id)).toHaveLength(0);
  });

  it("does not let a refresh that started on the old key send or save after the key changes", async () => {
    const c = (ctx = await setup());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    c.answers["sk-syn-one"] = { used: 96, gate: () => gate };
    c.answers["sk-syn-two"] = { used: 12.3 };
    const one = await secret(c, "Synthetic one", "sk-syn-one");
    const two = await secret(c, "Synthetic two", "sk-syn-two");
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic slow", kind: "subscription", provider: "synthetic", secretId: one.id }).then((r) => r.json() as { id: string });

    const pending = statusOf(c, source.id);
    await vi.waitFor(() => expect(c.calls.some((x) => x.authorization === "Bearer sk-syn-one")).toBe(true), { timeout: 15_000 });
    expect((await c.req("PATCH", `/api/funding-sources/${source.id}`, { secretId: two.id })).statusCode).toBe(200);
    release();
    await pending;
    expect(await rowsFor.readings(c, source.id), "the old key's late reading was not stored").toHaveLength(0);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(0);

    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 1230 });
    expect(await rowsFor.readings(c, source.id)).toHaveLength(1);
  });

  it("re-reads a source before calling when an earlier slow source let its key change: the five-minute refresh never sends or saves the old key", async () => {
    const c = (ctx = await setup());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    c.answers["sk-syn-a"] = { used: 50, gate: () => gate };
    c.answers["sk-syn-b-old"] = { used: 96 };
    c.answers["sk-syn-b-new"] = { used: 12.3 };
    const aKey = await secret(c, "Synthetic A key", "sk-syn-a");
    const bOld = await secret(c, "Synthetic B old", "sk-syn-b-old");
    const bNew = await secret(c, "Synthetic B new", "sk-syn-b-new");
    await c.req("POST", "/api/funding-sources", { name: "Synthetic A", kind: "subscription", provider: "synthetic", secretId: aKey.id });
    const b = await c.req("POST", "/api/funding-sources", { name: "Synthetic B", kind: "subscription", provider: "synthetic", secretId: bOld.id }).then((r) => r.json() as { id: string });

    const refreshing = c.refreshSyntheticQuota();
    await vi.waitFor(() => expect(c.calls.some((x) => x.authorization === "Bearer sk-syn-a")).toBe(true), { timeout: 15_000 });
    // While A is still slow, B's key changes to another account.
    expect((await c.req("PATCH", `/api/funding-sources/${b.id}`, { secretId: bNew.id })).statusCode).toBe(200);
    release();
    await refreshing;
    expect(c.calls.filter((x) => x.url === QUOTA_URL && x.authorization === "Bearer sk-syn-b-old"), "the old key is never sent after the change").toHaveLength(0);
    expect(c.calls.filter((x) => x.url === QUOTA_URL && x.authorization === "Bearer sk-syn-b-new"), "the new key is used once").toHaveLength(1);
    const readings = await rowsFor.readings(c, b.id);
    expect(readings).toHaveLength(1);
    expect(readings[0]!.used).toBe(1230);
    const samples = await rowsFor.samples(c, b.id);
    expect(samples).toHaveLength(1);
    expect(samples[0]!.utilization).toBeCloseTo(0.123, 5);
  });

  it("ignores quota readings, refusals and clean-run endings from runs that started before the account changed", async () => {
    const c = (ctx = await setup());
    c.answers["sk-syn-one"] = { used: 96 };
    const one = await secret(c, "Synthetic one", "sk-syn-one");
    const two = await secret(c, "Synthetic two", "sk-syn-two");
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic run guard", kind: "subscription", provider: "synthetic", secretId: one.id }).then((r) => r.json() as { id: string });
    const t1 = new Date(c.clock.at);
    const oldStart = new Date(t1.getTime() - 60_000);
    expect((await c.req("PATCH", `/api/funding-sources/${source.id}`, { secretId: two.id })).statusCode).toBe(200);

    // A quota event from a run that started on the old account is ignored.
    const oldReading = await c.funding.recordQuota(source.id, limitSamples(0.99, new Date(t1.getTime() + 3_600_000)), new Date(t1.getTime() + 5_000), c.db, oldStart);
    expect(oldReading).toEqual([]);
    expect(await c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, source.id))).toHaveLength(0);
    // A quota event from a run that started after the change is stored.
    const newReading = await c.funding.recordQuota(source.id, limitSamples(0.4, new Date(t1.getTime() + 3_600_000)), new Date(t1.getTime() + 5_000), c.db, new Date(t1.getTime() + 1_000));
    expect(newReading).toHaveLength(1);

    // A refusal from an old run does not mark the new account used up.
    const refusedOld = await recordUsedUp(c.db, { fundingSourceId: source.id, text: "error: Claude Max: You've hit your weekly limit", at: new Date(t1.getTime() + 6_000), runStartedAt: oldStart });
    expect(refusedOld).toBeNull();
    expect((await rowsFor.source(c, source.id))[0]!.usedUpUntil).toBeNull();
    // A refusal from a new run does, and an old clean run cannot end it; a new clean run does.
    const refusedNew = await recordUsedUp(c.db, { fundingSourceId: source.id, text: "error: Claude Max: You've hit your weekly limit", at: new Date(t1.getTime() + 7_000), runStartedAt: new Date(t1.getTime() + 2_000) });
    expect(refusedNew).not.toBeNull();
    expect(await endUsedUpOnCleanRun(c.db, { fundingSourceId: source.id, startedAt: oldStart }, new Date(t1.getTime() + 8_000))).toBe(false);
    expect((await rowsFor.source(c, source.id))[0]!.usedUpSince).not.toBeNull();
    expect(await endUsedUpOnCleanRun(c.db, { fundingSourceId: source.id, startedAt: new Date(t1.getTime() + 8_000) }, new Date(t1.getTime() + 9_000))).toBe(true);
    expect((await rowsFor.source(c, source.id))[0]!.usedUpSince).toBeNull();
    // Even a period that predates the old run cannot be ended by a run that started before the account changed.
    await c.db.update(fundingSources).set({ usedUpSince: new Date(t1.getTime() - 120_000), usedUpUntil: new Date(t1.getTime() + 3_600_000), usedUpResetKnown: true }).where(eq(fundingSources.id, source.id));
    expect(await endUsedUpOnCleanRun(c.db, { fundingSourceId: source.id, startedAt: oldStart }, new Date(t1.getTime() + 10_000))).toBe(false);
    expect((await rowsFor.source(c, source.id))[0]!.usedUpSince).not.toBeNull();
  });

  it("clears the old account's state when its attached secret's value is replaced or the secret is deleted under Settings → Secrets", async () => {
    const c = (ctx = await setup());
    c.answers["sk-syn-one"] = { used: 96 };
    c.answers["sk-syn-two"] = { used: 12.3 };
    const one = await secret(c, "Synthetic rotate", "sk-syn-one");
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic secret", kind: "subscription", provider: "synthetic", secretId: one.id }).then((r) => r.json() as { id: string });
    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 9600 });
    await c.db.update(fundingSources).set(oldHold()).where(eq(fundingSources.id, source.id));
    expect(await rowsFor.readings(c, source.id)).toHaveLength(1);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(1);

    // Replacing the attached key's value is a new account: old readings, samples, hold and flags are gone.
    const rotated = await c.req("PUT", `/api/secrets/${one.id}/value`, { value: "sk-syn-two" });
    expect(rotated.statusCode).toBe(200);
    expect(await rowsFor.readings(c, source.id)).toHaveLength(0);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(0);
    expect((await rowsFor.source(c, source.id))[0]).toMatchObject({ usedUpUntil: null, usedUpSince: null, quotaHeldNotified: false, quotaOverageNotified: false });
    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 1230 });
    const afterRotate = c.calls.filter((x) => x.url === QUOTA_URL).map((x) => x.authorization);
    expect(afterRotate.at(-1)).toBe("Bearer sk-syn-two");

    // Deleting the attached secret nulls the source's key and drops the new account's readings and hold too.
    await c.db.update(fundingSources).set(oldHold()).where(eq(fundingSources.id, source.id));
    const deleted = await c.req("DELETE", `/api/secrets/${one.id}`);
    expect(deleted.statusCode).toBe(204);
    expect(await rowsFor.readings(c, source.id)).toHaveLength(0);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(0);
    expect((await rowsFor.source(c, source.id))[0]).toMatchObject({ secretId: null, usedUpUntil: null, usedUpSince: null, quotaHeldNotified: false, quotaOverageNotified: false });
  });

  it("keeps the source and its readings unchanged when clearing them fails partway through (one transaction)", async () => {
    const c = (ctx = await setup());
    c.answers["sk-syn-one"] = { used: 96 };
    c.answers["sk-syn-two"] = { used: 12.3 };
    const one = await secret(c, "Synthetic atomic one", "sk-syn-one");
    const two = await secret(c, "Synthetic atomic two", "sk-syn-two");
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic atomic", kind: "subscription", provider: "synthetic", secretId: one.id }).then((r) => r.json() as { id: string });
    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 9600 });
    expect(await rowsFor.readings(c, source.id)).toHaveLength(1);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(1);

    // Force the sample delete to fail after the source update and earlier deletes would have run.
    await c.db.execute(sql`CREATE OR REPLACE FUNCTION fail_quota_sample_delete() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'forced delete failure'; END; $$ LANGUAGE plpgsql`);
    await c.db.execute(sql`CREATE TRIGGER fail_quota_sample_delete BEFORE DELETE ON quota_samples FOR EACH ROW EXECUTE FUNCTION fail_quota_sample_delete()`);

    const patched = await c.req("PATCH", `/api/funding-sources/${source.id}`, { secretId: two.id });
    expect(patched.statusCode).toBeGreaterThanOrEqual(500);
    const [row] = await rowsFor.source(c, source.id);
    expect(row).toMatchObject({ secretId: one.id, provider: "synthetic" });
    expect(await rowsFor.readings(c, source.id), "the source and its readings roll back together").toHaveLength(1);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(1);
    await c.db.execute(sql`DROP TRIGGER fail_quota_sample_delete ON quota_samples`);
    await c.db.execute(sql`DROP FUNCTION fail_quota_sample_delete()`);
  });

  it("keeps a no-key source's hold and history when the same key is granted to a second company and then revoked from it", async () => {
    const c = (ctx = await setup());
    const a = await company(c, "App Co");
    const b = await company(c, "Other Co");
    const one = await secret(c, "Ollama key", "sk-ollama-one");
    const source = await c.req("POST", "/api/funding-sources", { name: "Ollama shared", kind: "subscription", provider: "ollama" }).then((r) => r.json() as { id: string });
    await c.db.insert(costEvents).values({ fundingSourceId: source.id, companyId: a.id, costMicros: 1, occurredAt: new Date(c.clock.at) });
    expect((await grant(c, one.id, a.id, "OLLAMA_API_KEY")).statusCode).toBe(201);
    const resetsAt = new Date(c.clock.at.getTime() + 3_600_000);
    await c.db.insert(providerUsageReadings).values({ fundingSourceId: source.id, scope: "key", usedMicros: 500, takenAt: new Date(c.clock.at) });
    await c.db.insert(fundingWindowSummaries).values({ fundingSourceId: source.id, window: "seven_day", resetsAt, peakUtilization: 0.5 });
    await c.db.insert(quotaSamples).values({ fundingSourceId: source.id, window: "seven_day", utilization: 0.5, resetsAt });
    await c.db.insert(fundingQuotaHolds).values({ fundingSourceId: source.id, window: "seven_day" });
    await c.db.update(fundingSources).set({ ...oldHold(), accountChangedAt: null }).where(eq(fundingSources.id, source.id));

    const kept = async () => {
      const [row] = await rowsFor.source(c, source.id);
      expect(row).toMatchObject({
        usedUpUntil: expect.any(Date),
        usedUpSince: expect.any(Date),
        usedUpResetKnown: true,
        usedUpWindow: "the weekly limit",
        quotaHeldNotified: true,
        quotaOverageNotified: true,
        accountChangedAt: null,
      });
      expect(await c.db.select().from(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, source.id))).toHaveLength(1);
      expect(await rowsFor.samples(c, source.id)).toHaveLength(1);
      expect(await rowsFor.summaries(c, source.id)).toHaveLength(1);
      expect(await rowsFor.holds(c, source.id)).toHaveLength(1);
    };

    // The same secret granted to a second company leaves the key this source resolves to unchanged.
    const same = await grant(c, one.id, b.id, "OLLAMA_API_KEY");
    expect(same.statusCode).toBe(201);
    await kept();
    // Revoking it from the second company leaves the same key still granted to the first.
    expect((await c.req("DELETE", `/api/grants/${same.json().id}`)).statusCode).toBe(204);
    await kept();
  });

  it("keeps a no-key source's hold and history on a deploy-target grant and its revoke", async () => {
    const c = (ctx = await setup());
    const a = await company(c, "App Co");
    const b = await company(c, "Target Co");
    c.answers["sk-syn-one"] = { used: 96 };
    const one = await secret(c, "Synthetic one", "sk-syn-one");
    const two = await secret(c, "Synthetic two", "sk-syn-two");
    expect((await grant(c, one.id, a.id, "SYNTHETIC_API_KEY")).statusCode).toBe(201);
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic deploy target", kind: "subscription", provider: "synthetic" }).then((r) => r.json() as { id: string });
    await c.db.insert(costEvents).values({ fundingSourceId: source.id, companyId: a.id, costMicros: 1, occurredAt: new Date(c.clock.at) });
    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 9600, limit: 10_000 });
    await c.refreshSyntheticQuota();
    await c.db.insert(fundingQuotaHolds).values({ fundingSourceId: source.id, window: "synthetic_weekly" });
    await c.db.update(fundingSources).set(oldHold()).where(eq(fundingSources.id, source.id));

    const kept = async () => {
      const [row] = await rowsFor.source(c, source.id);
      expect(row).toMatchObject({ usedUpUntil: expect.any(Date), quotaHeldNotified: true, quotaOverageNotified: true, accountChangedAt: null });
      expect(await rowsFor.readings(c, source.id)).toHaveLength(1);
      expect(await rowsFor.warnings(c, source.id)).toHaveLength(3);
      expect(await rowsFor.samples(c, source.id)).toHaveLength(1);
      expect(await rowsFor.summaries(c, source.id)).toHaveLength(1);
      expect(await rowsFor.holds(c, source.id)).toHaveLength(1);
    };

    const [target] = await c.db.insert(deployTargets).values({ companyId: b.id, name: "prod", kind: "ssh", endpoint: "deploy@example.com" }).returning();
    const deployGrant = await grant(c, two.id, b.id, "SYNTHETIC_API_KEY", target!.id);
    expect(deployGrant.statusCode).toBe(201);
    await kept();
    expect((await c.req("DELETE", `/api/grants/${deployGrant.json().id}`)).statusCode).toBe(204);
    await kept();
  });

  it("clears a no-key source's hold and history when a different key is granted under its env name", async () => {
    const c = (ctx = await setup());
    const a = await company(c, "App Co");
    const b = await company(c, "Other Co");
    c.answers["sk-syn-one"] = { used: 96 };
    const one = await secret(c, "Synthetic one", "sk-syn-one");
    const two = await secret(c, "Synthetic two", "sk-syn-two");
    expect((await grant(c, one.id, a.id, "SYNTHETIC_API_KEY")).statusCode).toBe(201);
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic different key", kind: "subscription", provider: "synthetic" }).then((r) => r.json() as { id: string });
    await c.db.insert(costEvents).values({ fundingSourceId: source.id, companyId: a.id, costMicros: 1, occurredAt: new Date(c.clock.at) });
    expect((await c.req("POST", `/api/companies/${b.id}/agents`, { name: "Builder", agentKind: "opencode", model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", fundingSourceId: source.id })).statusCode).toBeLessThan(300);
    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 9600, limit: 10_000 });
    await c.refreshSyntheticQuota();
    await c.db.insert(fundingQuotaHolds).values({ fundingSourceId: source.id, window: "synthetic_weekly" });
    await c.db.update(fundingSources).set(oldHold()).where(eq(fundingSources.id, source.id));
    expect(await rowsFor.readings(c, source.id)).toHaveLength(1);

    const different = await grant(c, two.id, b.id, "SYNTHETIC_API_KEY");
    expect(different.statusCode, different.body).toBe(201);
    const [cleared] = await rowsFor.source(c, source.id);
    expect(cleared).toMatchObject({
      usedUpUntil: null,
      usedUpSince: null,
      usedUpResetKnown: false,
      usedUpWindow: null,
      quotaHeldNotified: false,
      quotaOverageNotified: false,
    });
    expect(cleared!.accountChangedAt).not.toBeNull();
    expect(await rowsFor.readings(c, source.id)).toHaveLength(0);
    expect(await rowsFor.warnings(c, source.id)).toHaveLength(0);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(0);
    expect(await rowsFor.summaries(c, source.id)).toHaveLength(0);
    expect(await rowsFor.holds(c, source.id)).toHaveLength(0);
  });

  it("clears a no-key Ollama source's hold and history when its granted key is rotated with a recent run", async () => {
    const c = (ctx = await setup());
    const { one, source } = await idleOllamaSource(c, 0);
    expect((await c.req("PUT", `/api/secrets/${one.id}/value`, { value: "sk-ollama-two" })).statusCode).toBe(200);
    await expectOldAccountCleared(c, source.id);
  });

  it("clears a no-key Ollama source's hold and history when its granted key is rotated after a run-free week", async () => {
    const c = (ctx = await setup());
    const { one, source } = await idleOllamaSource(c);
    await expectOldAccountKept(c, source.id);
    expect((await c.req("PUT", `/api/secrets/${one.id}/value`, { value: "sk-ollama-two" })).statusCode).toBe(200);
    await expectOldAccountCleared(c, source.id);
  });

  it("clears a no-key Ollama source's hold and history when its granted key is deleted after a run-free week", async () => {
    const c = (ctx = await setup());
    const { one, source } = await idleOllamaSource(c);
    expect((await c.req("DELETE", `/api/secrets/${one.id}`)).statusCode).toBe(204);
    await expectOldAccountCleared(c, source.id);
  });

  it("clears a no-key Ollama source's hold and history when its key is revoked and another granted after a run-free week", async () => {
    const c = (ctx = await setup());
    const { a, one, source, grantId } = await idleOllamaSource(c);
    const three = await secret(c, "Ollama third", "sk-ollama-three");
    expect((await c.req("DELETE", `/api/grants/${grantId}`)).statusCode).toBe(204);
    expect((await grant(c, three.id, a.id, "OLLAMA_API_KEY")).statusCode).toBe(201);
    await expectOldAccountCleared(c, source.id);
  });

  it("keeps a no-key Ollama source's hold and history when the same idle key is granted to a second company", async () => {
    const c = (ctx = await setup());
    const { b, one, source } = await idleOllamaSource(c);
    const same = await grant(c, one.id, b.id, "OLLAMA_API_KEY");
    expect(same.statusCode).toBe(201);
    await expectOldAccountKept(c, source.id);
    expect((await c.req("DELETE", `/api/grants/${same.json().id}`)).statusCode).toBe(204);
    await expectOldAccountKept(c, source.id);
  });

  it("keeps a no-key Ollama source's hold and history when an unrelated company's key is granted or rotated", async () => {
    const c = (ctx = await setup());
    const { b, source } = await idleOllamaSource(c);
    const two = await secret(c, "Unrelated key", "sk-ollama-unrelated");
    expect((await grant(c, two.id, b.id, "OLLAMA_API_KEY")).statusCode).toBe(201);
    await expectOldAccountKept(c, source.id);
    expect((await c.req("PUT", `/api/secrets/${two.id}/value`, { value: "sk-ollama-unrelated-new" })).statusCode).toBe(200);
    await expectOldAccountKept(c, source.id);
  });

  it("clears a no-key Ollama source's hold and history when one of two companies' keys is rotated", async () => {
    const c = (ctx = await setup());
    const a = await company(c, "App Co");
    const b = await company(c, "Other Co");
    const one = await secret(c, "Ollama one", "sk-ollama-one");
    const two = await secret(c, "Ollama two", "sk-ollama-two");
    const source = await c.req("POST", "/api/funding-sources", { name: "Ollama two keys", kind: "subscription", provider: "ollama" }).then((r) => r.json() as { id: string });
    expect((await grant(c, one.id, a.id, "OLLAMA_API_KEY")).statusCode).toBe(201);
    expect((await grant(c, two.id, b.id, "OLLAMA_API_KEY")).statusCode).toBe(201);
    await c.db.insert(costEvents).values([
      { fundingSourceId: source.id, companyId: a.id, costMicros: 1, occurredAt: new Date(c.clock.at) },
      { fundingSourceId: source.id, companyId: b.id, costMicros: 1, occurredAt: new Date(c.clock.at) },
    ]);
    await seedOldAccount(c, source.id, new Date(c.clock.at));
    expect((await c.req("PUT", `/api/secrets/${one.id}/value`, { value: "sk-ollama-one-new" })).statusCode).toBe(200);
    await expectOldAccountCleared(c, source.id);
  });

  it("clears a no-key Synthetic source's hold and history when one of two companies' keys is rotated", async () => {
    const c = (ctx = await setup());
    const a = await company(c, "App Co");
    const b = await company(c, "Other Co");
    const one = await secret(c, "Synthetic one", "sk-syn-one");
    const two = await secret(c, "Synthetic two", "sk-syn-two");
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic two keys", kind: "subscription", provider: "synthetic" }).then((r) => r.json() as { id: string });
    expect((await grant(c, one.id, a.id, "SYNTHETIC_API_KEY")).statusCode).toBe(201);
    expect((await grant(c, two.id, b.id, "SYNTHETIC_API_KEY")).statusCode).toBe(201);
    await c.db.insert(costEvents).values([
      { fundingSourceId: source.id, companyId: a.id, costMicros: 1, occurredAt: new Date(c.clock.at) },
      { fundingSourceId: source.id, companyId: b.id, costMicros: 1, occurredAt: new Date(c.clock.at) },
    ]);
    await seedOldAccount(c, source.id, new Date(c.clock.at));
    expect((await c.req("PUT", `/api/secrets/${one.id}/value`, { value: "sk-syn-one-new" })).statusCode).toBe(200);
    await expectOldAccountCleared(c, source.id);
  });

  it("records the account change when a deleted company's grant was the source's key, and ignores late events from the gone account (BOS-3869 + BOS-4729)", async () => {
    const c = (ctx = await setup());
    const a = await company(c, "Trial Co");
    await company(c, "Main Co");
    const one = await secret(c, "Synthetic only", "sk-syn-one");
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic deleted company", kind: "subscription", provider: "synthetic" }).then((r) => r.json() as { id: string });
    expect((await grant(c, one.id, a.id, "SYNTHETIC_API_KEY")).statusCode).toBe(201);
    await c.db.insert(costEvents).values({ fundingSourceId: source.id, companyId: a.id, costMicros: 1, occurredAt: new Date(c.clock.at) });
    await seedOldAccount(c, source.id, new Date(c.clock.at));
    await c.db.insert(providerQuotaReadings).values({ fundingSourceId: source.id, used: 10, limit: 100 });
    await c.db.insert(providerQuotaWarnings).values({ fundingSourceId: source.id, period: "p", threshold: 80 });

    expect((await c.req("DELETE", `/api/companies/${a.id}`, { name: "Trial Co" })).statusCode).toBe(200);
    await expectOldAccountCleared(c, source.id);
    expect(await rowsFor.readings(c, source.id)).toHaveLength(0);
    expect(await rowsFor.warnings(c, source.id)).toHaveLength(0);

    const changedAt = (await rowsFor.source(c, source.id))[0]!.accountChangedAt!;
    const oldStart = new Date(changedAt.getTime() - 60_000);
    expect(await c.funding.recordQuota(source.id, limitSamples(0.99, new Date(changedAt.getTime() + 3_600_000)), new Date(changedAt.getTime() + 5_000), c.db, oldStart)).toEqual([]);
    expect(await recordUsedUp(c.db, { fundingSourceId: source.id, text: "error: Claude Max: You've hit your weekly limit", at: new Date(changedAt.getTime() + 6_000), runStartedAt: oldStart })).toBeNull();
    expect(await endUsedUpOnCleanRun(c.db, { fundingSourceId: source.id, startedAt: oldStart }, new Date(changedAt.getTime() + 7_000))).toBe(false);
  });

  it("does not let a Synthetic refresh started before a company delete save the gone account's reading", async () => {
    const c = (ctx = await setup());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    c.answers["sk-syn-one"] = { used: 96, gate: () => gate };
    c.answers["sk-syn-two"] = { used: 12.3 };
    const a = await company(c, "Trial Co");
    const b = await company(c, "Main Co");
    const one = await secret(c, "Synthetic one", "sk-syn-one");
    const two = await secret(c, "Synthetic two", "sk-syn-two");
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic slow delete", kind: "subscription", provider: "synthetic" }).then((r) => r.json() as { id: string });
    expect((await grant(c, one.id, a.id, "SYNTHETIC_API_KEY")).statusCode).toBe(201);
    await c.db.insert(costEvents).values({ fundingSourceId: source.id, companyId: a.id, costMicros: 1, occurredAt: new Date(c.clock.at) });

    const pending = statusOf(c, source.id);
    await vi.waitFor(() => expect(c.calls.some((x) => x.authorization === "Bearer sk-syn-one")).toBe(true), { timeout: 15_000 });
    expect((await c.req("DELETE", `/api/companies/${a.id}`, { name: "Trial Co" })).statusCode).toBe(200);
    release();
    await pending;
    expect(await rowsFor.readings(c, source.id), "the old account's late reading was not stored").toHaveLength(0);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(0);

    await c.db.insert(costEvents).values({ fundingSourceId: source.id, companyId: b.id, costMicros: 1, occurredAt: new Date(c.clock.at) });
    expect((await grant(c, two.id, b.id, "SYNTHETIC_API_KEY")).statusCode).toBe(201);
    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 1230 });
    expect(await rowsFor.readings(c, source.id)).toHaveLength(1);
  });
});
