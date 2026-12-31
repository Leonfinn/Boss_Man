// BOS-4260: the Ollama card shows ollama.com's own spend and balance as the headline while OpenCode 1.x makes
// Boss Man's per-run estimate read low. The responses are the documented shapes at docs.ollama.com/api/balance.md
// and /api/cloud-usage.md (read 12 Dec 2026). Each test fails on the old code: there was no providerAccount at all.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, secretGrants } from "../src/db/schema.js";

const BALANCE = "https://ollama.com/api/balance";
const USAGE = "https://ollama.com/api/usage?range=7d";

/** The documented /api/balance response: a used-up-looking plan with $60 allowance and $56.77 left. */
const balance = (remaining = 56.77, allowance = 60) => ({
  included: { balance_usd: remaining, allowance_usd: allowance, period: { from: "2026-11-15T09:30:00Z", until: "2026-12-15T09:30:00Z" } },
  purchased: { balance_usd: 0 },
});
/** The documented /api/usage?range=7d totals (BOS-3540's own 1–4 Dec figures): 59.5M tokens, $26.99. */
const usage = (usd = 26.99, requests = 540) => ({
  range: "7d",
  scope: "self",
  granularity: "day",
  from: "2026-12-04T00:00:00Z",
  until: "2026-12-11T00:00:00Z",
  totals: { request_count: requests, usage_usd: usd, input_tokens: 59_500_000, cached_input_tokens: 0, output_tokens: 269_500 },
  buckets: [],
});

type Answer = unknown | "fail";
type Settings = {
  balance?: Answer;
  usage?: Answer;
  /** Answers chosen by the bearer key the source sends, for different-account tests. */
  byKey?: Record<string, { balance?: Answer; usage?: Answer }>;
  key?: string | null;
};
type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(settings: Settings) {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const clock = { at: new Date("2026-12-10T10:00:00.000Z") };
  const now = () => new Date(clock.at);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    calls.push({ url, authorization });
    const key = authorization?.replace(/^Bearer /, "") ?? "";
    const per = settings.byKey?.[key];
    const answer =
      (per ? (url === BALANCE ? per.balance : url === USAGE ? per.usage : undefined) : undefined) ??
      (url === BALANCE ? settings.balance : url === USAGE ? settings.usage : undefined);
    if (answer === undefined) return new Response("{}", { status: 404 });
    if (answer === "fail") return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as typeof globalThis.fetch;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, fetch, now });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  // A secret holding the Ollama key, the same one the runs use, granted to the company as OLLAMA_API_KEY.
  let secretId: string | null = null;
  if (settings.key !== null) {
    const { secret } = (await req("POST", "/api/secrets", { name: "Ollama key", kind: "generic", value: settings.key ?? "sk-ollama-secret" })).json();
    await db.insert(secretGrants).values({ secretId: secret.id, companyId: company.id, envName: "OLLAMA_API_KEY" });
    secretId = secret.id;
  }
  return { ...built, db, close, req, calls, company, clock, settings, secretId };
}

/** A company used the source just now: only the key of a company that uses a source may read it (BOS-3545). */
const used = (t: Ctx, id: string, companyId = t.company.id) => t.db.insert(costEvents).values({ fundingSourceId: id, companyId, costMicros: 1, occurredAt: new Date(t.clock.at) });
/** An Ollama source the first company uses. */
const ollama = async (t: Ctx, extra: Record<string, unknown> = {}) => {
  const s = (await t.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama", ...extra })).json() as { id: string };
  await used(t, s.id);
  return s;
};
const statusOf = (t: Ctx, id: string) => t.req("GET", `/api/funding-sources/${id}/status`).then((r) => r.json());

describe("Ollama card: ollama.com's own figure (BOS-4260)", () => {
  it("shows the account's own balance and spend, read with the key the runs use, and never the key", async () => {
    ctx = await setup({ balance: balance(), usage: usage() });
    const s = await ollama(ctx);
    const res = await ctx.req("GET", `/api/funding-sources/${s.id}/status`);
    expect(res.statusCode).toBe(200);
    expect(res.json().providerAccount).toMatchObject({
      remainingMicros: 56_770_000,
      allowanceMicros: 60_000_000,
      spentMicros: 3_230_000,
      periodEnd: "2026-12-15T09:30:00Z",
      windowSpentMicros: 26_990_000,
      windowRequests: 540,
      ageSeconds: expect.any(Number),
    });
    const call = ctx.calls.find((x) => x.url === BALANCE)!;
    expect(call.authorization).toBe("Bearer sk-ollama-secret");
    expect(res.body).not.toContain("sk-ollama-secret");
  });

  it("keeps every figure on a second load inside the 5-minute cache", async () => {
    ctx = await setup({ balance: balance(), usage: usage() });
    const s = await ollama(ctx);
    await statusOf(ctx, s.id);
    ctx.clock.at = new Date(ctx.clock.at.getTime() + 2 * 60_000);
    const cached = (await statusOf(ctx, s.id)).providerAccount;
    // The reset date, purchased credit and 7-day account usage survive the cached load (they used to vanish).
    expect(cached).toMatchObject({
      remainingMicros: 56_770_000,
      allowanceMicros: 60_000_000,
      spentMicros: 3_230_000,
      periodStart: "2026-11-15T09:30:00Z",
      periodEnd: "2026-12-15T09:30:00Z",
      purchasedMicros: 0,
      windowSpentMicros: 26_990_000,
      windowRequests: 540,
      ageSeconds: 120,
    });
    expect(ctx.calls.filter((x) => x.url === BALANCE)).toHaveLength(1);
    expect(ctx.calls.filter((x) => x.url === USAGE)).toHaveLength(1);
  });

  it("keeps a real $0 spent and the full headline on a fresh cycle read twice", async () => {
    ctx = await setup({ balance: balance(60, 60), usage: usage(0, 0) });
    const s = await ollama(ctx);
    const first = (await statusOf(ctx, s.id)).providerAccount;
    expect(first).toMatchObject({
      remainingMicros: 60_000_000,
      allowanceMicros: 60_000_000,
      spentMicros: 0,
      periodEnd: "2026-12-15T09:30:00Z",
      purchasedMicros: 0,
      windowSpentMicros: 0,
      windowRequests: 0,
    });
    ctx.clock.at = new Date(ctx.clock.at.getTime() + 2 * 60_000);
    const second = (await statusOf(ctx, s.id)).providerAccount;
    expect(second).toMatchObject({
      remainingMicros: 60_000_000,
      allowanceMicros: 60_000_000,
      spentMicros: 0,
      periodEnd: "2026-12-15T09:30:00Z",
      windowSpentMicros: 0,
      windowRequests: 0,
      ageSeconds: 120,
    });
  });

  it("keeps Boss Man's own estimate when Ollama's figure can't be read (no key)", async () => {
    ctx = await setup({ key: null, balance: balance(), usage: usage() });
    const s = await ollama(ctx);
    const res = await ctx.req("GET", `/api/funding-sources/${s.id}/status`);
    expect(res.json().providerAccount).toBeNull();
    // Nothing is asked of ollama.com when there is no key.
    expect(ctx.calls.find((x) => x.url === BALANCE)).toBeUndefined();
  });

  it("keeps the estimate, not a guessed balance, when Ollama answers 503 or a legacy plan", async () => {
    ctx = await setup({ balance: "fail", usage: "fail" });
    const s = await ollama(ctx);
    expect((await statusOf(ctx, s.id)).providerAccount).toBeNull();

    // A legacy plan sends percentages, not a dollar balance: nothing to show, so the card keeps the estimate.
    ctx = await setup({ balance: { included: { session: { remaining_percent: 75, resets_at: "2026-12-13T07:00:00Z" }, weekly: { remaining_percent: 40, resets_at: "2026-12-15T00:00:00Z" } }, purchased: { balance_usd: 0 } }, usage: usage() });
    const s2 = await ollama(ctx);
    expect((await statusOf(ctx, s2.id)).providerAccount).toBeNull();
    // With nothing stored, the failed attempt is still backed off instead of calling ollama.com on every load.
    await statusOf(ctx, s2.id);
    expect(ctx.calls.filter((x) => x.url === BALANCE)).toHaveLength(1);
  });

  it("reads the balance and usage for an api_credit and an api_payg Ollama source too", async () => {
    ctx = await setup({ balance: balance(), usage: usage() });
    const s = (await ctx.req("POST", "/api/funding-sources", { name: "Ollama credits", kind: "api_credit", provider: "ollama", monthlyGrantUsd: 60, cycleAnchor: new Date("2026-11-15T09:30:00Z").toISOString() })).json();
    await used(ctx, s.id);
    const a = (await statusOf(ctx, s.id)).providerAccount;
    expect(a).toMatchObject({ remainingMicros: 56_770_000, allowanceMicros: 60_000_000, spentMicros: 3_230_000 });
    const p = (await ctx.req("POST", "/api/funding-sources", { name: "Ollama payg", kind: "api_payg", provider: "ollama" })).json();
    await used(ctx, p.id);
    expect((await statusOf(ctx, p.id)).providerAccount).toMatchObject({ remainingMicros: 56_770_000, allowanceMicros: 60_000_000, spentMicros: 3_230_000 });
  });

  it("keeps the last good reading on a failed refresh, and hides it once its period has ended", async () => {
    ctx = await setup({ balance: balance(), usage: usage() });
    const s = await ollama(ctx);
    await statusOf(ctx, s.id);
    ctx.settings.balance = "fail";
    ctx.settings.usage = "fail";
    ctx.clock.at = new Date("2026-12-10T10:06:00.000Z");
    const kept = (await statusOf(ctx, s.id)).providerAccount;
    expect(kept).toMatchObject({
      remainingMicros: 56_770_000,
      allowanceMicros: 60_000_000,
      spentMicros: 3_230_000,
      periodEnd: "2026-12-15T09:30:00Z",
      windowSpentMicros: 26_990_000,
      windowRequests: 540,
      ageSeconds: 360,
    });
    // After the period's reset the old balance is not the current one; with the refresh still failing, show none.
    ctx.clock.at = new Date("2026-12-15T09:31:00.000Z");
    expect((await statusOf(ctx, s.id)).providerAccount).toBeNull();
  });

  it("uses no company grant when two companies hold different Ollama keys, and reads an attached key", async () => {
    ctx = await setup({ balance: balance(), usage: usage(), key: "sk-ollama-a" });
    // A second company with its own OLLAMA_API_KEY grant.
    const { company } = (await ctx.req("POST", "/api/companies", { name: "Other Co" })).json();
    const { secret } = (await ctx.req("POST", "/api/secrets", { name: "Other Ollama key", kind: "generic", value: "sk-ollama-b" })).json();
    await ctx.db.insert(secretGrants).values({ secretId: secret.id, companyId: company.id, envName: "OLLAMA_API_KEY" });

    const source = await ollama(ctx);
    await used(ctx, source.id, company.id);
    expect((await statusOf(ctx, source.id)).providerAccount).toBeNull();
    expect(ctx.calls.find((x) => x.url === BALANCE)).toBeUndefined();

    // Attaching a key to the source makes it clear which account to read.
    const attached = await ollama(ctx, { name: "Ollama attached", secretId: ctx.secretId });
    expect((await statusOf(ctx, attached.id)).providerAccount).toMatchObject({ remainingMicros: 56_770_000 });
    expect(ctx.calls.find((x) => x.url === BALANCE)?.authorization).toBe("Bearer sk-ollama-a");
  });

  it("never reads a source's balance with the only Ollama key when it belongs to a company that doesn't use the source (BOS-3545)", async () => {
    ctx = await setup({ key: null, balance: balance(), usage: usage() });
    const { company } = (await ctx.req("POST", "/api/companies", { name: "Other Co" })).json();
    const { secret } = (await ctx.req("POST", "/api/secrets", { name: "Other Ollama key", kind: "generic", value: "sk-ollama-b" })).json();
    await ctx.db.insert(secretGrants).values({ secretId: secret.id, companyId: company.id, envName: "OLLAMA_API_KEY" });
    const ours = await ollama(ctx);
    expect((await statusOf(ctx, ours.id)).providerAccount).toBeNull();
    expect(ctx.calls.filter((x) => x.url === BALANCE)).toEqual([]);

    // The same key does read a source its own company uses, and nobody else does.
    const theirs = (await ctx.req("POST", "/api/funding-sources", { name: "Other Ollama", kind: "subscription", provider: "ollama" })).json();
    await used(ctx, theirs.id, company.id);
    expect((await statusOf(ctx, theirs.id)).providerAccount).toMatchObject({ remainingMicros: 56_770_000 });
    expect(ctx.calls.filter((x) => x.url === BALANCE).map((x) => x.authorization)).toEqual(["Bearer sk-ollama-b"]);
  });

  it("drops the cached balance when the source's key changes, so the new account reads at once", async () => {
    ctx = await setup({
      key: null,
      byKey: {
        "sk-ollama-one": { balance: balance(10, 60), usage: usage(1, 10) },
        "sk-ollama-two": { balance: balance(20, 60), usage: usage(2, 20) },
      },
    });
    const one = (await ctx.req("POST", "/api/secrets", { name: "Ollama one", kind: "generic", value: "sk-ollama-one" })).json().secret;
    const two = (await ctx.req("POST", "/api/secrets", { name: "Ollama two", kind: "generic", value: "sk-ollama-two" })).json().secret;
    const source = await ollama(ctx, { name: "Ollama switch", secretId: one.id });
    expect((await statusOf(ctx, source.id)).providerAccount).toMatchObject({ remainingMicros: 10_000_000 });
    const patched = await ctx.req("PATCH", `/api/funding-sources/${source.id}`, { secretId: two.id });
    expect(patched.statusCode).toBe(200);
    expect((await statusOf(ctx, source.id)).providerAccount).toMatchObject({ remainingMicros: 20_000_000, windowSpentMicros: 2_000_000 });
  });

  it("takes the attached key off when the source's provider changes without a new key, so the old key never reaches the new provider", async () => {
    ctx = await setup({ key: null, balance: balance(), usage: usage() });
    const { secret } = (await ctx.req("POST", "/api/secrets", { name: "Old provider key", kind: "generic", value: "sk-old-provider-secret" })).json();
    const card = await ollama(ctx, { name: "Card move", kind: "api_payg", secretId: secret.id });
    await statusOf(ctx, card.id);
    expect(ctx.calls.find((x) => x.url === BALANCE)?.authorization).toBe("Bearer sk-old-provider-secret");

    // Moving the source to OpenRouter without a new key clears the attached key instead of sending it to openrouter.ai.
    const moved = await ctx.req("PATCH", `/api/funding-sources/${card.id}`, { provider: "openrouter" });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().secretId).toBeNull();
    const status = await statusOf(ctx, card.id);
    expect(status.providerUsage).toBeNull();
    expect(ctx.calls.filter((x) => x.url.startsWith("https://openrouter.ai"))).toEqual([]);

    // Moving a source to a gateway without a new key stops its model list asking the gateway with the old key too.
    const modelList = await ollama(ctx, { name: "Model move", kind: "api_payg", secretId: secret.id });
    const moved2 = await ctx.req("PATCH", `/api/funding-sources/${modelList.id}`, { provider: "gateway" });
    expect(moved2.json().secretId).toBeNull();
    const start = ctx.calls.length;
    await ctx.req("GET", `/api/companies/${ctx.company.id}/models?refresh=1`);
    expect(ctx.calls.slice(start).filter((x) => x.authorization === "Bearer sk-old-provider-secret")).toEqual([]);
  });

  it("is per source: two Ollama sources on different keys each read their own account", async () => {
    ctx = await setup({
      key: null,
      byKey: {
        "sk-ollama-one": { balance: balance(10, 60), usage: usage(1, 10) },
        "sk-ollama-two": { balance: balance(20, 60), usage: usage(2, 20) },
      },
    });
    const one = (await ctx.req("POST", "/api/secrets", { name: "Ollama one", kind: "generic", value: "sk-ollama-one" })).json().secret;
    const two = (await ctx.req("POST", "/api/secrets", { name: "Ollama two", kind: "generic", value: "sk-ollama-two" })).json().secret;
    const first = await ollama(ctx, { name: "Ollama first", secretId: one.id });
    const second = await ollama(ctx, { name: "Ollama second", secretId: two.id });
    const [a, b] = await Promise.all([statusOf(ctx!, first.id), statusOf(ctx!, second.id)]);
    expect(a.providerAccount).toMatchObject({ remainingMicros: 10_000_000, windowSpentMicros: 1_000_000, windowRequests: 10 });
    expect(b.providerAccount).toMatchObject({ remainingMicros: 20_000_000, windowSpentMicros: 2_000_000, windowRequests: 20 });
    const sent = ctx.calls.filter((x) => x.url === BALANCE).map((x) => x.authorization).sort();
    expect(sent).toEqual(["Bearer sk-ollama-one", "Bearer sk-ollama-two"]);
  });
});
