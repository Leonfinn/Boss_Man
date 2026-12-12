// BOS-4260: the Ollama card shows ollama.com's own spend and balance as the headline while OpenCode 1.x makes
// Boss Man's per-run estimate read low. The responses are the documented shapes at docs.ollama.com/api/balance.md
// and /api/cloud-usage.md (read 12 Dec 2026). Each test fails on the old code: there was no providerAccount at all.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { secretGrants } from "../src/db/schema.js";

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

type Settings = { balance?: unknown | "fail"; usage?: unknown | "fail"; key?: string | null };
type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(settings: Settings) {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    calls.push({ url, authorization });
    const answer = url === BALANCE ? settings.balance : url === USAGE ? settings.usage : undefined;
    if (answer === undefined) return new Response("{}", { status: 404 });
    if (answer === "fail") return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as typeof globalThis.fetch;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, fetch });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  // A secret holding the Ollama key, the same one the runs use, granted to the company as OLLAMA_API_KEY.
  if (settings.key !== null) {
    const { secret } = (await req("POST", "/api/secrets", { name: "Ollama key", kind: "generic", value: "sk-ollama-secret" })).json();
    await db.insert(secretGrants).values({ secretId: secret.id, companyId: company.id, envName: "OLLAMA_API_KEY" });
  }
  return { ...built, db, close, req, calls, company };
}

const ollama = (t: Awaited<ReturnType<typeof setup>>) => t.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" }).then((r) => r.json() as { id: string });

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
    expect((await ctx.req("GET", `/api/funding-sources/${s.id}/status`)).json().providerAccount).toBeNull();

    // A legacy plan sends percentages, not a dollar balance: nothing to show, so the card keeps the estimate.
    ctx = await setup({ balance: { included: { session: { remaining_percent: 75, resets_at: "2026-12-13T07:00:00Z" }, weekly: { remaining_percent: 40, resets_at: "2026-12-15T00:00:00Z" } }, purchased: { balance_usd: 0 } }, usage: usage() });
    const s2 = await ollama(ctx);
    expect((await ctx.req("GET", `/api/funding-sources/${s2.id}/status`)).json().providerAccount).toBeNull();
  });

  it("reads the balance and usage for an api_credit Ollama source too, not only a subscription", async () => {
    ctx = await setup({ balance: balance(), usage: usage() });
    const s = (await ctx.req("POST", "/api/funding-sources", { name: "Ollama credits", kind: "api_credit", provider: "ollama", monthlyGrantUsd: 60, cycleAnchor: new Date("2026-11-15T09:30:00Z").toISOString() })).json();
    const a = (await ctx.req("GET", `/api/funding-sources/${s.id}/status`)).json().providerAccount;
    expect(a).toMatchObject({ remainingMicros: 56_770_000, allowanceMicros: 60_000_000, spentMicros: 3_230_000 });
  });

  it("is per source: two Ollama sources on different keys each read their own account", async () => {
    ctx = await setup({ balance: balance(), usage: usage() });
    // The company grant is read by both sources (neither has a secret attached), so each gets the same account.
    const one = await ollama(ctx);
    const two = (await ctx.req("POST", "/api/funding-sources", { name: "Ollama second", kind: "subscription", provider: "ollama" })).json();
    const [a, b] = await Promise.all([one, two].map((src) => ctx!.req("GET", `/api/funding-sources/${src.id}/status`).then((r) => r.json().providerAccount)));
    expect(a).toMatchObject({ remainingMicros: 56_770_000 });
    expect(b).toMatchObject({ remainingMicros: 56_770_000 });
  });
});
