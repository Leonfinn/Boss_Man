// BOS-3545: the daily funding readback for every source whose provider publishes a figure. Ollama's own daily usage
// (tokens decide, dollars are for information) against the cost rows Boss Man booked to the source the same UTC day: a gap
// beyond the tolerance raises one CEO card naming both figures, a match raises none, a second day's gap folds into the open
// card, and the next day that agrees clears it. OpenRouter's all-time total is compared day on day. A source with no figure
// says so, sources on one account are compared as one, and no source is ever read with another company's key.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, decisions, fundingReadbacks } from "../src/db/schema.js";
import { alertClearing } from "../src/services/alert-clearing.js";
import { compareExact, exactWords, figuresApart, READBACK_FLOOR_MICROS } from "../src/services/stuck-ledger-funding.js";

const OLLAMA_URL = "https://ollama.com/api/usage?range=7d";
const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";
/** What only the CEO's card may say: the owner's Funding card must never carry an instruction. */
const INSTRUCTIONS = /check first|find which runs|say what you found/i;

type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx;

/** One day of Ollama's reply, as its docs give it. */
const ollamaDay = (day: string, usd: number, tokens: number) => ({ from: `${day}T00:00:00Z`, until: "x", request_count: 10, usage_usd: usd, input_tokens: tokens - 1000, cached_input_tokens: 0, output_tokens: 1000 });
const ollamaBody = (days: object[]) => ({ range: "7d", scope: "self", granularity: "day", buckets: days });

async function setup() {
  const clock = { at: new Date("2026-12-02T01:30:00Z") };
  const calls: { url: string; auth: string | null }[] = [];
  const answers: Record<string, { status: number; body: unknown }> = {};
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ url, auth });
    // An answer for one key ("<url> <key>") comes before the answer for any key.
    const a = answers[`${url} ${auth?.replace("Bearer ", "")}`] ?? answers[url];
    return a ? new Response(JSON.stringify(a.body), { status: a.status }) : new Response("{}", { status: 404 });
  }) as typeof globalThis.fetch;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, fetch, now: () => new Date(clock.at), tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const company = async (name: string) => ((await req("POST", "/api/companies", { name })).json() as { company: { id: string } }).company.id;
  const companyId = await company("App Co");
  const secret = async (name: string, value: string) => ((await req("POST", "/api/secrets", { name, kind: "generic", value })).json() as { secret: { id: string } }).secret.id;
  /** A source with its own key attached (a new secret, or the one given), or with none. */
  const source = async (name: string, provider: string, kind: string, key: string | null = "test-key-value", secretId?: string) => {
    const id = secretId ?? (key === null ? undefined : await secret(`${name} key`, key));
    return (await req("POST", "/api/funding-sources", { name, kind, provider, ...(id ? { secretId: id } : {}) })).json() as { id: string };
  };
  const grant = async (secretId: string, company: string, envName: string) => expect((await req("POST", `/api/secrets/${secretId}/grants`, { companyId: company, envName })).statusCode).toBe(201);
  /** A cost row booked to the source at `iso` (UTC). */
  const cost = (fundingSourceId: string, iso: string, usd: number, tokens: number, company = companyId) =>
    db.insert(costEvents).values({ fundingSourceId, companyId: company, costMicros: Math.round(usd * 1_000_000), inputTokens: tokens - 1000, outputTokens: 1000, occurredAt: new Date(`${iso}Z`) });
  const ollama = (days: object[], key?: string) => (answers[key ? `${OLLAMA_URL} ${key}` : OLLAMA_URL] = { status: 200, body: ollamaBody(days) });
  const cards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->'fault'->>'kind' = 'funding-figure-mismatch'`));
  const openCards = async () => (await cards()).filter((c) => c.status === "open");
  const closer = () => alertClearing(db, { isConnected: () => false, hasRoom: async () => true, now: () => new Date(clock.at) });
  const status = async (id: string) => (await req("GET", `/api/funding-sources/${id}/status`)).json();
  const kept = async (id: string, day = "2026-12-01") => (await db.select().from(fundingReadbacks).where(and(eq(fundingReadbacks.fundingSourceId, id), eq(fundingReadbacks.day, day))))[0];
  const ollamaCalls = () => calls.filter((c) => c.url.startsWith("https://ollama.com"));
  return { db, built, clock, calls, ollamaCalls, answers, company, secret, grant, source, cost, ollama, cards, openCards, closer, status, kept, close: async () => (await built.app.close(), await close()) };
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

  it("tokens decide when the provider sent them, dollars only when it did not, and neither is nothing to compare", () => {
    expect(compareExact({ micros: 1_000_000, tokens: 59_000_000 }, { micros: 1_000_000, tokens: 1_800_000 })).toBe("gap");
    expect(compareExact({ micros: 5_000_000, tokens: 20_000_000 }, { micros: 10_000_000, tokens: 20_000_000 })).toBe("agree");
    expect(compareExact({ micros: 5_000_000, tokens: null }, { micros: 10_000_000, tokens: 20_000_000 })).toBe("gap");
    expect(compareExact({ micros: null, tokens: null }, { micros: 10_000_000, tokens: 20_000_000 })).toBe("unread");
  });

  it("the words claim no more than was found: a small gap is not 'within 15%', nor is an account-wide total that is far higher", () => {
    const r = { ok: true as const, from: new Date(0), until: new Date(1), period: "a day" };
    expect(exactWords(["A"], "ollama", { ...r, usedMicros: null, tokens: 100_000 }, { micros: 0, tokens: 20_000 }, "agree")).toContain("too small to count");
    const wide = exactWords(["A"], "openrouter", { ...r, usedMicros: 90_000_000, tokens: null, oneSided: true }, { micros: 1_000_000, tokens: 5 }, "agree");
    expect(wide).toContain("covers the whole account");
    expect(wide).not.toContain("15%");
    expect(exactWords(["A"], "ollama", { ...r, usedMicros: null, tokens: 1_000_000 }, { micros: 0, tokens: 20_000_000 }, "gap")).toContain("(Boss Man's is 20 times Ollama's)");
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
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`funding-figure-mismatch:${o.id}`);
    // One call for the day, with the source's own key in the header only.
    expect(ctx.ollamaCalls()).toEqual([{ url: OLLAMA_URL, auth: "Bearer test-key-value" }]);
    // The owner's card keeps what was found, both figures in it, word for word what funding-readback-render.test.tsx (apps/web) draws...
    const st = await ctx.status(o.id);
    expect(st.readback).toMatchObject({ against: expect.stringContaining("Ollama"), none: null, last: { day: "2026-12-01", verdict: "gap" } });
    const line =
      'Boss Man booked $0.90 and 1.0 million tokens to "Ollama Cloud" for 2026-12-01 (UTC); Ollama\'s own figure for the same period is $27.00 and 30.0 million tokens. The token counts are more than 15% apart (Ollama\'s is 30 times Boss Man\'s). Ollama\'s figure also counts any use of the same account outside Boss Man. The dollars are for information only: Boss Man books the list price, and Ollama charges some models half price off-peak.';
    expect(st.readback.last.words).toBe(line);
    // ...and no instruction: that is on the CEO's card alone, after the same words.
    expect(st.readback.last.words).not.toMatch(INSTRUCTIONS);
    expect(q).toContain(line);
    expect(q).toContain("find which runs' tokens or cost are missing or extra, then say what you found");
    // Another pass the same day calls nobody and adds nothing.
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(1);
    expect(ctx.ollamaCalls()).toHaveLength(1);
  });

  it("a match within the tolerance raises none, and records the agreement", async () => {
    const o = await ctx.source("Ollama Cloud", "ollama", "api_payg");
    await ctx.cost(o.id, "2026-12-01T10:00:00", 9.5, 19_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 10, 20_000_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(0);
    const row = await ctx.kept(o.id);
    expect(row).toMatchObject({ verdict: "agree" });
    expect(row!.words).toContain("The token counts agree within 15%");
  });

  it("equal tokens at half the dollars (Ollama's off-peak price) agree, and the words say the dollars are for information", async () => {
    const o = await ctx.source("Ollama Cloud", "ollama", "api_payg");
    await ctx.cost(o.id, "2026-12-01T10:00:00", 20, 20_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 10, 20_000_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(0);
    const row = await ctx.kept(o.id);
    expect(row).toMatchObject({ verdict: "agree" });
    expect(row!.words).toContain("$20.00");
    expect(row!.words).toContain("$10.00");
    expect(row!.words).toContain("The dollars are for information only");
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
    expect(await ctx.cards()).toHaveLength(1);
    expect(await ctx.openCards()).toHaveLength(1);

    ctx.clock.at = new Date("2026-12-04T01:30:00Z");
    await ctx.cost(o.id, "2026-12-03T10:00:00", 5, 5_000_000);
    ctx.ollama([ollamaDay("2026-12-03", 5.2, 5_100_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.closer().check()).toBe(1);
    expect(await ctx.openCards()).toHaveLength(0);
  });

  it("a reply with only a request count is not compared, says why, and leaves an open card alone", async () => {
    const o = await ctx.source("Ollama plan", "ollama", "subscription");
    await ctx.cost(o.id, "2026-12-01T10:00:00", 1, 1_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 30, 30_000_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.openCards()).toHaveLength(1);

    ctx.clock.at = new Date("2026-12-03T01:30:00Z");
    ctx.ollama([{ from: "2026-12-02T00:00:00Z", until: "x", request_count: 1200 }]);
    await ctx.built.ledger.pass();
    expect(await ctx.kept(o.id, "2026-12-02")).toMatchObject({ verdict: "unread", words: "Not compared for 2026-12-02 (UTC): Ollama's reply gave no token count for 2026-12-02, only 1,200 requests." });
    expect(await ctx.closer().check()).toBe(0);
    expect(await ctx.openCards()).toHaveLength(1);
  });

  it("Ollama refusing the call is kept as not compared, with the answer", async () => {
    const o = await ctx.source("Ollama Cloud", "ollama", "api_payg");
    ctx.answers[OLLAMA_URL] = { status: 401, body: { error: "unauthorized" } };
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(0);
    expect(await ctx.kept(o.id)).toMatchObject({ verdict: "unread", words: expect.stringContaining("answered 401") });
  });
});

describe("two sources on one Ollama account are compared as one", () => {
  // The figure is the account's, so each source alone would look short by the other's use.
  const twoKeys = async () => [await ctx.source("Ollama plan", "ollama", "subscription", "key-one"), await ctx.source("Ollama extra", "ollama", "api_payg", "key-two")] as const;

  it.each([
    ["one secret for both", "secret"],
    ["two keys on the one account", "keys"],
  ])("%s: the use booked to both adds up to the account's figure, so no card", async (_n, how) => {
    const secretId = await ctx.secret("Ollama key", "key-one");
    const a = await ctx.source("Ollama plan", "ollama", "subscription", null, secretId);
    const b = await ctx.source("Ollama extra", "ollama", "api_payg", how === "secret" ? null : "key-two", how === "secret" ? secretId : undefined);
    await ctx.cost(a.id, "2026-12-01T10:00:00", 6, 6_000_000);
    await ctx.cost(b.id, "2026-12-01T11:00:00", 4, 4_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 10, 10_000_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(0);
    for (const s of [a, b]) {
      const row = await ctx.kept(s.id);
      expect(row).toMatchObject({ verdict: "agree" });
      expect(row!.words).toContain("together (they share one Ollama account)");
      expect(row!.words).toContain('"Ollama plan"');
      expect(row!.words).toContain('"Ollama extra"');
      expect(row!.words).toContain("10.0 million tokens");
    }
  });

  it("a real gap on the account raises one card, not one per source, and a third day's agreement clears it", async () => {
    const [a, b] = await twoKeys();
    await ctx.cost(a.id, "2026-12-01T10:00:00", 1, 1_000_000);
    await ctx.cost(b.id, "2026-12-01T10:00:00", 1, 1_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 30, 30_000_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(1);

    ctx.clock.at = new Date("2026-12-03T01:30:00Z");
    ctx.ollama([ollamaDay("2026-12-02", 30, 30_000_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.cards()).toHaveLength(1);

    ctx.clock.at = new Date("2026-12-04T01:30:00Z");
    await ctx.cost(a.id, "2026-12-03T10:00:00", 2, 2_000_000);
    await ctx.cost(b.id, "2026-12-03T10:00:00", 3, 3_000_000);
    ctx.ollama([ollamaDay("2026-12-03", 5, 5_000_000)]);
    await ctx.built.ledger.pass();
    expect(await ctx.closer().check()).toBe(1);
    expect(await ctx.openCards()).toHaveLength(0);
  });

  it("two accounts with different figures stay two comparisons", async () => {
    const [a, b] = await twoKeys();
    await ctx.cost(a.id, "2026-12-01T10:00:00", 6, 6_000_000);
    await ctx.cost(b.id, "2026-12-01T10:00:00", 1, 1_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 6, 6_000_000)], "key-one");
    ctx.ollama([ollamaDay("2026-12-01", 9, 9_000_000)], "key-two");
    await ctx.built.ledger.pass();
    expect(await ctx.kept(a.id)).toMatchObject({ verdict: "agree" });
    expect(await ctx.kept(b.id)).toMatchObject({ verdict: "gap" });
    expect((await ctx.cards()).map((c) => (c.context as { fault: { key: string } }).fault.key)).toEqual([`funding-figure-mismatch:${b.id}`]);
  });
});

describe("a source is only ever read with its own companies' key", () => {
  it("a company with no key: no other company's key is used, and the card says there is no outside figure until one is added", async () => {
    const other = await ctx.company("Other Co");
    const theirs = await ctx.source("Other Ollama", "ollama", "subscription", null);
    const ours = await ctx.source("Our Ollama", "ollama", "subscription", null);
    await ctx.grant(await ctx.secret("other key", "other-co-key"), other, "OLLAMA_API_KEY");
    await ctx.cost(theirs.id, "2026-12-01T10:00:00", 5, 5_000_000, other);
    await ctx.cost(ours.id, "2026-12-01T10:00:00", 1, 1_000_000);
    ctx.ollama([ollamaDay("2026-12-01", 5, 5_000_000)], "other-co-key");
    await ctx.built.ledger.pass();
    // One call: the other company's own source with its own key.
    expect(ctx.ollamaCalls().map((c) => c.auth)).toEqual(["Bearer other-co-key"]);
    expect(await ctx.kept(theirs.id)).toMatchObject({ verdict: "agree" });
    expect(await ctx.kept(ours.id)).toMatchObject({ verdict: "unread" });
    expect(await ctx.cards()).toHaveLength(0);
    const none = "No outside figure to check against: no company using this source has an Ollama API key (add it as OLLAMA_API_KEY in Settings → Secrets).";
    expect((await ctx.status(ours.id)).readback).toEqual({ against: null, none, last: null });

    // Its own key added: the next day it is compared with its own account's figure.
    await ctx.grant(await ctx.secret("our key", "our-key"), (await ctx.db.select({ id: costEvents.companyId }).from(costEvents).where(eq(costEvents.fundingSourceId, ours.id)))[0]!.id, "OLLAMA_API_KEY");
    ctx.clock.at = new Date("2026-12-03T01:30:00Z");
    await ctx.cost(ours.id, "2026-12-02T10:00:00", 2, 2_000_000);
    ctx.ollama([ollamaDay("2026-12-02", 2, 2_000_000)], "our-key");
    await ctx.built.ledger.pass();
    expect((await ctx.status(ours.id)).readback).toMatchObject({ none: null, last: { day: "2026-12-02", verdict: "agree" } });
    // Neither stored key reaches either card's data.
    for (const id of [ours.id, theirs.id]) expect(JSON.stringify(await ctx.status(id))).not.toMatch(/our-key|other-co-key/);
  });

  it("a source two companies use: one of them with no key, or with a different one, is no single account to read", async () => {
    const other = await ctx.company("Other Co");
    const o = await ctx.source("Shared Ollama", "ollama", "subscription", null);
    await ctx.cost(o.id, "2026-12-01T10:00:00", 1, 1_000_000);
    const [{ id: home }] = (await ctx.db.select({ id: costEvents.companyId }).from(costEvents)) as [{ id: string }];
    await ctx.cost(o.id, "2026-12-01T10:00:00", 1, 1_000_000, other);
    const key = await ctx.secret("home key", "home-key");
    await ctx.grant(key, home, "OLLAMA_API_KEY");
    expect((await ctx.status(o.id)).readback.none).toContain("not every company using this source has an Ollama API key");
    await ctx.grant(await ctx.secret("other key", "other-co-key"), other, "OLLAMA_API_KEY");
    expect((await ctx.status(o.id)).readback.none).toContain("different Ollama API keys");
    await ctx.built.ledger.pass();
    expect(ctx.ollamaCalls()).toHaveLength(0);
  });

  it("a source nobody has used for a week has no key to read with, and says so", async () => {
    const o = await ctx.source("Idle Ollama", "ollama", "subscription", null);
    expect((await ctx.status(o.id)).readback.none).toContain("no run has used this source in the last 7 days");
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
    expect((await ctx.kept(r.id, "2026-12-02"))!.words).not.toMatch(INSTRUCTIONS);

    // The all-time total went down (a new key): not a day's use, so nothing is compared and the card stays.
    ctx.clock.at = new Date("2026-12-04T01:30:00Z");
    ctx.answers[OPENROUTER_KEY_URL] = { status: 200, body: { data: { usage: 1 } } };
    await ctx.built.ledger.pass();
    expect(await ctx.kept(r.id, "2026-12-03")).toMatchObject({ verdict: "unread", words: expect.stringContaining("lower than last time") });
    expect(await ctx.closer().check()).toBe(0);
    expect(await ctx.openCards()).toHaveLength(1);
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
