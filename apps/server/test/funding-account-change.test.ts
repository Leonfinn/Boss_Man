// BOS-4729: after a funding source's key or provider changes, no reading saved from the old account may be shown on
// the card or used by the quota hold. Synthetic's saved quota readings, hold samples, warnings, window history and
// failure backoff all belong to the old account; so do Ollama's/OpenRouter's usage readings. These tests fail on the
// old code, which left Synthetic's readings, samples, warnings and backoff in place.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { fundingQuotaHolds, fundingWindowSummaries, providerQuotaReadings, providerQuotaWarnings, quotaSamples } from "../src/db/schema.js";

const QUOTA_URL = "https://api.synthetic.new/v2/quotas";
const weekly = (usedPercent: number) => ({
  subscription: { limit: 500, requests: 0, renewsAt: "2026-12-10T12:00:00.000Z" },
  planWeeklyLimit: { nextRegenAt: "2026-12-10T12:00:00.000Z", percentRemaining: 100 - usedPercent, nextRegenPercent: 2 },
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
  const clock = { at: new Date("2026-12-10T10:00:00.000Z") };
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
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { ...built, db, close, req, calls, answers, clock, advance: (ms: number) => (clock.at = new Date(clock.at.getTime() + ms)) };
}

const statusOf = (c: Ctx, id: string) => c.req("GET", `/api/funding-sources/${id}/status`).then((r) => r.json());
const rowsFor = {
  readings: (c: Ctx, id: string) => c.db.select().from(providerQuotaReadings).where(eq(providerQuotaReadings.fundingSourceId, id)),
  warnings: (c: Ctx, id: string) => c.db.select().from(providerQuotaWarnings).where(eq(providerQuotaWarnings.fundingSourceId, id)),
  samples: (c: Ctx, id: string) => c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, id)),
  summaries: (c: Ctx, id: string) => c.db.select().from(fundingWindowSummaries).where(eq(fundingWindowSummaries.fundingSourceId, id)),
  holds: (c: Ctx, id: string) => c.db.select().from(fundingQuotaHolds).where(eq(fundingQuotaHolds.fundingSourceId, id)),
};

async function secret(c: Ctx, name: string, value: string) {
  return (await c.req("POST", "/api/secrets", { name, kind: "generic", value })).json().secret as { id: string };
}

describe("a funding source's account change drops the old account's readings (BOS-4729)", () => {
  it("clears Synthetic's quota readings, hold samples, warnings, window history, holds and failure backoff on a key change", async () => {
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

    // Attach the second key: the old reading and backoff are gone, so the new key is read at once.
    const patched = await c.req("PATCH", `/api/funding-sources/${source.id}`, { secretId: two.id });
    expect(patched.statusCode).toBe(200);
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

  it("does not let a refresh started on the old key save its reading after the key changes", async () => {
    const c = (ctx = await setup());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    c.answers["sk-syn-one"] = { used: 96, gate: () => gate };
    c.answers["sk-syn-two"] = { used: 12.3 };
    const one = await secret(c, "Synthetic one", "sk-syn-one");
    const two = await secret(c, "Synthetic two", "sk-syn-two");
    const source = await c.req("POST", "/api/funding-sources", { name: "Synthetic slow", kind: "subscription", provider: "synthetic", secretId: one.id }).then((r) => r.json() as { id: string });

    const pending = statusOf(c, source.id);
    for (let i = 0; i < 50 && !c.calls.some((x) => x.authorization === "Bearer sk-syn-one"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(c.calls.some((x) => x.authorization === "Bearer sk-syn-one")).toBe(true);
    expect((await c.req("PATCH", `/api/funding-sources/${source.id}`, { secretId: two.id })).statusCode).toBe(200);
    release();
    await pending;
    expect(await rowsFor.readings(c, source.id), "the old key's late reading was not stored").toHaveLength(0);
    expect(await rowsFor.samples(c, source.id)).toHaveLength(0);

    expect((await statusOf(c, source.id)).providerQuota).toMatchObject({ used: 1230 });
    expect(await rowsFor.readings(c, source.id)).toHaveLength(1);
  });
});
