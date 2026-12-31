// BOS-3337: the provider's own read-only usage figure beside Boss Man's count on the Funding card. Only
// OpenRouter has one a plain API key may read (its key endpoint, all time; its credits endpoint, account-wide),
// cached like Synthetic's. A provider with no endpoint, or a source with no key, shows nothing rather than a
// guessed number, and the key never appears in the answer.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";

type Built = Awaited<ReturnType<ReturnType<typeof setup>["build"]>>;
let ctx: Built | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const KEY_URL = "https://openrouter.ai/api/v1/key";
const CREDITS_URL = "https://openrouter.ai/api/v1/credits";

function setup() {
  const clock = { at: new Date("2026-12-02T10:00:00.000Z") };
  const now = () => new Date(clock.at);
  const calls: string[] = [];
  const auths: Array<{ url: string; authorization: string | null }> = [];
  const answers: Record<string, { status: number; body: unknown }> = {
    [KEY_URL]: { status: 200, body: { data: { label: "sk-or-...abcd", usage: 2.75, limit: 50, limit_remaining: 47.25, is_free_tier: false } } },
    [CREDITS_URL]: { status: 200, body: { data: { total_credits: 60, total_usage: 2.75 } } },
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    auths.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    const a = answers[url];
    if (!a) return new Response("{}", { status: 404 });
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body), { status: a.status });
  }) as typeof globalThis.fetch;
  const build = async () => {
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, fetch, now, tickOnWake: false, workspaceRoot: "/ws" });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
    const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
    const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json();
    return { ...built, db, close, req, company, calls, auths, answers, clock };
  };
  return { build };
}

const status = async (c: Built, id: string) => (await c.req("GET", `/api/funding-sources/${id}/status`)).json();

describe("the provider's own usage figure (BOS-3337)", () => {
  it("shows OpenRouter's key usage, all time, beside Boss Man's count, cached for 5 minutes, and never the key", async () => {
    const c = (ctx = await setup().build());
    const { secret } = (await c.req("POST", "/api/secrets", { name: "OpenRouter key", kind: "generic", value: "sk-or-secret" })).json();
    const source = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter", secretId: secret.id })).json() as { id: string };
    await c.req("POST", "/api/cost-events", { fundingSourceId: source.id, companyId: c.company.id, costUsd: 1.8 });

    const first = await c.req("GET", `/api/funding-sources/${source.id}/status`);
    expect(first.statusCode).toBe(200);
    expect(first.json().providerUsage).toMatchObject({ scope: "key", usedMicros: 2_750_000, limitMicros: 50_000_000, ageSeconds: 0 });
    // Boss Man's own figure is separate, and the two are not the same period.
    expect(first.json().totalSpentMicros).toBe(1_800_000);
    expect(c.calls.filter((u) => u === KEY_URL)).toHaveLength(1);
    expect(first.body).not.toContain("sk-or-secret");

    // Inside the 5-minute cache: served without asking again.
    c.clock.at = new Date(c.clock.at.getTime() + 2 * 60_000);
    const cached = await status(c, source.id);
    expect(c.calls.filter((u) => u === KEY_URL)).toHaveLength(1);
    expect(cached.providerUsage.ageSeconds).toBe(120);
    expect(JSON.stringify(cached)).not.toContain("sk-or-secret");
  });

  it("falls back to the account-wide credits endpoint only when the key endpoint sends no usage", async () => {
    const c = (ctx = await setup().build());
    const { secret } = (await c.req("POST", "/api/secrets", { name: "OpenRouter key", kind: "generic", value: "sk-or-secret" })).json();
    const source = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter", secretId: secret.id })).json() as { id: string };
    c.answers[KEY_URL] = { status: 401, body: {} };
    const view = (await status(c, source.id)).providerUsage;
    expect(view).toMatchObject({ scope: "account", usedMicros: 2_750_000, limitMicros: null });
    expect(c.calls).toContain(CREDITS_URL);
  });

  it("reports the key's all-time usage with no limit when the key has no spending limit, not 0", async () => {
    const c = (ctx = await setup().build());
    const { secret } = (await c.req("POST", "/api/secrets", { name: "OpenRouter key", kind: "generic", value: "sk-or-secret" })).json();
    const source = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter", secretId: secret.id })).json() as { id: string };
    c.answers[KEY_URL] = { status: 200, body: { data: { usage: 2.75, limit: null } } };
    expect((await status(c, source.id)).providerUsage).toMatchObject({ scope: "key", usedMicros: 2_750_000, limitMicros: null });
  });

  it("shows nothing for a source with no key, and never calls the provider", async () => {
    const c = (ctx = await setup().build());
    const source = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter" })).json() as { id: string };
    const view = (await status(c, source.id)).providerUsage;
    expect(view).toBeNull();
    expect(c.calls.filter((u) => u === KEY_URL || u === CREDITS_URL)).toHaveLength(0);
  });

  it("doesn't guess between two companies' OpenRouter keys, and reads an attached key", async () => {
    const c = (ctx = await setup().build());
    const { company: other } = (await c.req("POST", "/api/companies", { name: "Other Co" })).json();
    const { secret: a } = (await c.req("POST", "/api/secrets", { name: "OpenRouter A", kind: "generic", value: "sk-or-a" })).json();
    const { secret: b } = (await c.req("POST", "/api/secrets", { name: "OpenRouter B", kind: "generic", value: "sk-or-b" })).json();
    await c.req("POST", `/api/secrets/${a.id}/grants`, { companyId: c.company.id, envName: "OPENROUTER_API_KEY" });
    await c.req("POST", `/api/secrets/${b.id}/grants`, { companyId: other.id, envName: "OPENROUTER_API_KEY" });
    const source = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter" })).json() as { id: string };
    expect((await status(c, source.id)).providerUsage).toBeNull();
    expect(c.calls.filter((u) => u === KEY_URL || u === CREDITS_URL)).toHaveLength(0);

    // Attaching the key makes it clear which account to read.
    const attached = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter attached", kind: "api_payg", provider: "openrouter", secretId: a.id })).json() as { id: string };
    expect((await status(c, attached.id)).providerUsage).toMatchObject({ usedMicros: 2_750_000 });
    expect(c.auths.find((x) => x.url === KEY_URL)?.authorization).toBe("Bearer sk-or-a");
  });

  it("shows nothing for a provider with no read-only endpoint (OpenAI needs an admin key)", async () => {
    const c = (ctx = await setup().build());
    const { secret } = (await c.req("POST", "/api/secrets", { name: "OpenAI key", kind: "generic", value: "sk-openai-secret" })).json();
    const source = (await c.req("POST", "/api/funding-sources", { name: "OpenAI", kind: "api_payg", provider: "openai", secretId: secret.id })).json() as { id: string };
    expect((await status(c, source.id)).providerUsage).toBeNull();
    expect(c.calls).toHaveLength(0);
  });

  it("keeps the last good reading with its age when the provider call fails, and is blank when there never was one", async () => {
    const c = (ctx = await setup().build());
    const { secret } = (await c.req("POST", "/api/secrets", { name: "OpenRouter key", kind: "generic", value: "sk-or-secret" })).json();
    const source = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter", secretId: secret.id })).json() as { id: string };
    await status(c, source.id);
    c.answers[KEY_URL] = { status: 500, body: {} };
    c.answers[CREDITS_URL] = { status: 500, body: {} };
    c.clock.at = new Date(c.clock.at.getTime() + 6 * 60_000);
    expect((await status(c, source.id)).providerUsage).toMatchObject({ usedMicros: 2_750_000, ageSeconds: 360 });

    // The failed call is remembered: within the next minute the card reuses the old reading instead of
    // waiting on the provider again, then tries once more after the backoff passes.
    const before = c.calls.filter((u) => u === KEY_URL).length;
    c.clock.at = new Date(c.clock.at.getTime() + 30_000);
    await status(c, source.id);
    expect(c.calls.filter((u) => u === KEY_URL)).toHaveLength(before);
    c.clock.at = new Date(c.clock.at.getTime() + 60_000);
    await status(c, source.id);
    expect(c.calls.filter((u) => u === KEY_URL)).toHaveLength(before + 1);
  });
});
