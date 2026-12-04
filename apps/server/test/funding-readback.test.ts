// BOS-3545: the daily funding readback for every source whose provider publishes a figure. Ollama's own daily usage
// (tokens and dollars) against the cost rows Boss Man booked to the source the same UTC day: a gap beyond the tolerance
// raises one CEO card naming both figures, a match raises none, a second day's gap folds into the open card, and the
// next day that agrees clears it. OpenRouter's all-time total is compared day on day. A source with no figure says so.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, decisions, fundingReadbacks } from "../src/db/schema.js";
import { alertClearing } from "../src/services/alert-clearing.js";
import { compareExact, figuresApart, READBACK_FLOOR_MICROS } from "../src/services/stuck-ledger-funding.js";

const OLLAMA_URL = "https://ollama.com/api/usage?range=7d";
const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";

type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx;

/** One day of Ollama's reply, as its docs give it. */
const ollamaDay = (day: string, usd: number, tokens: number) => ({ from: `${day}T00:00:00Z`, until: "x", request_count: 10, usage_usd: usd, input_tokens: tokens - 1000, cached_input_tokens: 0, output_tokens: 1000 });

async function setup() {
  const clock = { at: new Date("2026-12-02T01:30:00Z") };
  const calls: string[] = [];
  const answers: Record<string, { status: number; body: unknown }> = {};
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const a = answers[url];
    return a ? new Response(JSON.stringify(a.body), { status: a.status }) : new Response("{}", { status: 404 });
  }) as typeof globalThis.fetch;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, fetch, now: () => new Date(clock.at), tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const source = async (name: string, provider: string, kind: string, withKey = true) => {
    const secretId = withKey ? ((await req("POST", "/api/secrets", { name: `${name} key`, kind: "generic", value: "test-key-value" })).json() as { secret: { id: string } }).secret.id : undefined;
    return (await req("POST", "/api/funding-sources", { name, kind, provider, ...(secretId ? { secretId } : {}) })).json() as { id: string };
  };
  /** A cost row booked to the source at `iso` (UTC). */
  const cost = (fundingSourceId: string, iso: string, usd: number, tokens: number) =>
    db.insert(costEvents).values({ fundingSourceId, companyId, costMicros: Math.round(usd * 1_000_000), inputTokens: tokens - 1000, outputTokens: 1000, occurredAt: new Date(`${iso}Z`) });
  const ollama = (days: ReturnType<typeof ollamaDay>[]) => (answers[OLLAMA_URL] = { status: 200, body: { range: "7d", scope: "self", granularity: "day", buckets: days } });
  const cards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->'fault'->>'kind' = 'funding-figure-mismatch'`));
  const closer = () => alertClearing(db, { isConnected: () => false, hasRoom: async () => true, now: () => new Date(clock.at) });
  const status = async (id: string) => (await req("GET", `/api/funding-sources/${id}/status`)).json();
  return { db, built, clock, calls, answers, companyId, source, cost, ollama, cards, closer, status, close: async () => (await built.app.close(), await close()) };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

describe("the exact comparison (pure)", () => {
  it("apart means beyond 15% of the larger figure and beyond the floor", () => {
    expect(figuresApart(26_990_000, 1_460_000, READBACK_FLOOR_MICROS)).toBe(true);
    expect(figuresApart(10_000_000, 9_000_000, READBACK_FLOOR_MICROS)).toBe(false);
    // 50% apart but only 30 cents: noise, not a mismatch.
    expect(figuresApart(600_000, 300_000, READBACK_FLOOR_MICROS)).toBe(false);
  });

  it("one-sided (an account-wide figure): only Boss Man booking more counts", () => {
    expect(figuresApart(20_000_000, 2_000_000, READBACK_FLOOR_MICROS, true)).toBe(false);
    expect(figuresApart(2_000_000, 20_000_000, READBACK_FLOOR_MICROS, true)).toBe(true);
  });

  it("tokens alone can make a gap when the dollars agree", () => {
    expect(compareExact({ micros: 1_000_000, tokens: 59_000_000 }, { micros: 1_000_000, tokens: 1_800_000 })).toBe("gap");
    expect(compareExact({ micros: 1_000_000, tokens: null }, { micros: 1_000_000, tokens: 1_800_000 })).toBe("agree");
  });
});

describe("the daily readback, Ollama (BOS-3545)", () => {
  it("a provider figure 30 times Boss Man's raises exactly one CEO card naming both figures", async () => {
    const o = await ctx.source("Ollama Cloud", "ollama", "api_payg");
    await ctx.cost(o.id, "2026-12-01T10:00:00", 0.9, 1_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 27, 30_000_000)]);
    await ctx.built.ledger.pass();
    const cards = await ctx.cards();
    expect(cards).toHaveLength(1);
    const q = cards[0]!.question;
    expect(q).toContain('"Ollama Cloud"');
    expect(q).toContain("Boss Man booked $0.90 and 1.0 million tokens");
    expect(q).toContain("$27.00 and 30.0 million tokens");
    expect(q).toContain("30 times");
    expect(q).toContain("2026-12-01");
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`funding-figure-mismatch:${o.id}`);
    // The key went in the header only and was read from Secrets; one call for the day.
    expect(ctx.calls.filter((u) => u === OLLAMA_URL)).toHaveLength(1);
    // The result is kept and shown on the card with both figures.
    const st = await ctx.status(o.id);
    expect(st.readback).toMatchObject({ against: expect.stringContaining("Ollama"), none: null, last: { day: "2026-12-01", verdict: "gap" } });
    expect(st.readback.last.words).toContain("$27.00");
    // Another pass the same day calls nobody and adds nothing.
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(1);
    expect(ctx.calls.filter((u) => u === OLLAMA_URL)).toHaveLength(1);
  });

  it("a match within the tolerance raises none, and records the agreement", async () => {
    const o = await ctx.source("Ollama Cloud", "ollama", "api_payg");
    await ctx.cost(o.id, "2026-12-01T10:00:00", 9.5, 19_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 10, 20_000_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(0);
    const [row] = await ctx.db.select().from(fundingReadbacks).where(eq(fundingReadbacks.fundingSourceId, o.id));
    expect(row).toMatchObject({ day: "2026-12-01", verdict: "agree" });
    expect(row!.words).toContain("They agree within 15%");
  });

  it("a second day's gap does not raise a second card while the first is open; a day that agrees clears it", async () => {
    const o = await ctx.source("Ollama Cloud", "ollama", "subscription");
    await ctx.cost(o.id, "2026-12-01T10:00:00", 1, 1_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 30, 30_000_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(1);
    // Same day: still apart, the closer leaves it open.
    expect(await ctx.closer().check()).toBe(0);

    ctx.clock.at = new Date("2026-12-03T01:30:00Z");
    await ctx.cost(o.id, "2026-12-02T10:00:00", 1, 1_000_000);
    ctx.ollama([ollamaDay("2026-12-02", 25, 25_000_000)]);
    await ctx.built.ledger.pass();
    const after = await ctx.cards();
    expect(after).toHaveLength(1);
    expect(after.filter((c) => c.status === "open")).toHaveLength(1);

    ctx.clock.at = new Date("2026-12-04T01:30:00Z");
    await ctx.cost(o.id, "2026-12-03T10:00:00", 5, 5_000_000);
    ctx.ollama([ollamaDay("2026-12-03", 5.2, 5_100_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.closer().check()).toBe(1);
    expect((await ctx.cards()).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("no Ollama key: nothing is called, no card, and the card says why it wasn't compared", async () => {
    const o = await ctx.source("Ollama plan", "ollama", "subscription", false);
    await ctx.cost(o.id, "2026-12-01T10:00:00", 1, 1_000_000);
    await ctx.built.ledger.pass();
    expect(ctx.calls.filter((u) => u.startsWith("https://ollama.com"))).toHaveLength(0);
    expect(await ctx.cards()).toHaveLength(0);
    const st = await ctx.status(o.id);
    expect(st.readback.last).toMatchObject({ verdict: "unread", words: expect.stringContaining("OLLAMA_API_KEY") });
  });

  it("Ollama refusing the call is kept as not compared, with the answer", async () => {
    const o = await ctx.source("Ollama Cloud", "ollama", "api_payg");
    ctx.answers[OLLAMA_URL] = { status: 401, body: { error: "unauthorized" } };
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(0);
    const [row] = await ctx.db.select().from(fundingReadbacks).where(eq(fundingReadbacks.fundingSourceId, o.id));
    expect(row).toMatchObject({ verdict: "unread", words: expect.stringContaining("answered 401") });
  });
});

describe("the daily readback, OpenRouter day on day", () => {
  it("the first day only takes a reading; the next compares the difference with the cost booked in between", async () => {
    const r = await ctx.source("OpenRouter", "openrouter", "api_payg");
    ctx.answers[OPENROUTER_KEY_URL] = { status: 200, body: { data: { usage: 10 } } };
    await ctx.built.ledger.pass();
    expect((await ctx.status(r.id)).readback.last).toMatchObject({ verdict: "unread", words: expect.stringContaining("first daily reading") });

    ctx.clock.at = new Date("2026-12-03T01:30:00Z");
    await ctx.cost(r.id, "2026-12-02T12:00:00", 0.5, 100_000);
    ctx.answers[OPENROUTER_KEY_URL] = { status: 200, body: { data: { usage: 22 } } };
    await ctx.built.ledger.pass();
    const cards = await ctx.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("$0.50");
    expect(cards[0]!.question).toContain("$12.00");
  });
});

describe("a source with no outside figure", () => {
  it("is not compared, and its card says so in plain words", async () => {
    const b = await ctx.source("Bedrock", "bedrock", "api_payg");
    await ctx.cost(b.id, "2026-12-01T10:00:00", 50, 5_000_000);
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(0);
    const st = await ctx.status(b.id);
    expect(st.readback).toEqual({ against: null, none: expect.stringMatching(/^No outside figure to check against: Amazon Bedrock/), last: null });
  });
});
