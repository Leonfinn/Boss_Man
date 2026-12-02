import { afterEach, describe, expect, it, vi } from "vitest";
import { wikiSectionEmbeddings } from "../src/db/schema.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";

const KEY = "sk-or-test-secret-key-123456";
const DIMS = 768;
// Words that mean the same thing share a concept, so the fake embedder puts them close together.
const CONCEPT: Record<string, string> = { login: "auth", authentication: "auth", signin: "auth", password: "auth", invoice: "money", billing: "money" };
function fakeVector(text: string) {
  const v = new Array(DIMS).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) v[parseInt([...(CONCEPT[w] ?? w)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(), 10) % DIMS] += 1;
  return v;
}

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

async function setup(failing = { on: false }) {
  const inputs: string[][] = [];
  const auth: string[] = [];
  const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (failing.on) return new Response("secret provider detail", { status: 500 });
    auth.push(String((init?.headers as Record<string, string>).authorization));
    const body = JSON.parse(String(init?.body)) as { input: string[]; dimensions: number };
    inputs.push(body.input);
    return Response.json({ data: body.input.map((s, index) => ({ index, embedding: fakeVector(s) })) });
  });
  const { randomBytes } = await import("node:crypto");
  const { buildApp } = await import("../src/app.js");
  const { openPglite } = await import("../src/db/client.js");
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, fetch: fetchFn as unknown as typeof fetch, semanticDebounceMs: 0 });
  t = { ...built, db, master: { version: 1, key: randomBytes(32) }, close: async () => (await built.app.close(), await close()) } as unknown as TestApp;
  const { cookie } = await signIn(t);
  const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "Acme" })).json() as { company: { id: string } };
  const secret = (await req("POST", "/api/secrets", { name: "embeddings key", kind: "generic", value: KEY })).json() as { secret: { id: string } };
  const settings = (over: object = {}) => req("PUT", `/api/companies/${company.id}/wiki-semantic`, { enabled: true, baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-embedding-001", secretId: secret.secret.id, ...over });
  const write = async (title: string, body: string, replace = false) => {
    const r = await built.wiki.write(company.id, { title, body, replace, agentId: null, runId: null });
    await built.semantic.drain();
    return r.page;
  };
  const rows = () => t!.db.select().from(wikiSectionEmbeddings);
  return { ...built, db, company: company.id, req, settings, write, rows, inputs, auth, fetchFn, failing, secretId: secret.secret.id };
}

describe("semantic wiki search", () => {
  it("embeds sections after a write, only the changed ones, and drops removed ones", async () => {
    const s = await setup();
    await s.settings();
    const p = await s.write("Handbook", "# Handbook\nintro text\n## Login\nhow to sign in\n## Billing\nsend an invoice");
    expect((await s.rows()).map((r) => r.sectionPath).sort()).toEqual(["Handbook", "Handbook > Billing", "Handbook > Login"]);
    expect(s.inputs.flat()).toHaveLength(3);
    s.inputs.length = 0;
    await s.write("Handbook", "# Handbook\nintro text\n## Login\nhow to sign in\n## Billing\nsend a new invoice");
    expect(s.inputs.flat()).toHaveLength(1);
    expect(s.inputs[0]![0]).toContain("new invoice");
    // Removing the Login section is a deliberate rewrite, so it needs replace: true (BOS-430).
    await s.write("Handbook", "# Handbook\nintro text\n## Billing\nsend a new invoice", true);
    expect((await s.rows()).map((r) => r.sectionPath).sort()).toEqual(["Handbook", "Handbook > Billing"]);
    expect((await s.rows())[0]!.pageId).toBe(p.id);
    expect(s.auth.every((a) => a === `Bearer ${KEY}`)).toBe(true);
  });

  it("fuses meaning with full text: finds a section that shares no word with the query", async () => {
    const s = await setup();
    await s.settings();
    await s.write("Security", "## Authentication\nusers prove who they are with a password\n## Other\nnothing relevant here");
    await s.write("Misc", "## Lunch\npizza on fridays");
    expect(await s.wiki.ftsSearch(s.company, "login")).toEqual([]);
    const hits = await s.wiki.search(s.company, "login");
    expect(hits[0]).toMatchObject({ slug: "security", path: "Authentication" });
    expect(hits[0]!.snippet).toContain("password");
  });

  it("ignores rows made with another model", async () => {
    const s = await setup();
    await s.settings();
    await s.write("Security", "## Authentication\nusers prove who they are with a password");
    expect(await s.wiki.search(s.company, "login")).toHaveLength(1);
    await s.semantic.setSettings(s.company, { model: "other/model" });
    expect(await s.semantic.similar(s.company, "login")).toEqual([]);
    expect((await s.wiki.search(s.company, "login")).map((h) => h.path)).toEqual([]);
    s.fetchFn.mockClear();
    await s.semantic.reindexAll(s.company);
    await s.semantic.drain();
    expect((await s.rows())[0]!.model).toBe("other/model");
  });

  it("falls back to full text when the provider fails, without leaking the key or the reply", async () => {
    const s = await setup();
    await s.settings();
    await s.write("Security", "## Login\nlogin steps");
    const warn = vi.spyOn(s.app.log, "warn");
    s.failing.on = true;
    const hits = await s.wiki.search(s.company, "login");
    expect(hits.map((h) => h.path)).toEqual(["Login"]);
    await s.write("Security", "## Login\nlogin steps changed");
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("500");
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain("secret provider detail");
  });

  it("does nothing when off: no provider calls, full-text results only", async () => {
    const s = await setup();
    await s.write("Security", "## Authentication\npassword rules");
    await s.write("Misc", "## Login\nlogin steps");
    expect(s.fetchFn).not.toHaveBeenCalled();
    expect((await s.wiki.search(s.company, "login")).map((h) => h.path)).toEqual(["Login"]);
    expect(await s.rows()).toEqual([]);
  });

  it("re-embeds everything on demand", async () => {
    const s = await setup();
    await s.write("Security", "## Authentication\npassword rules");
    await s.settings();
    await s.semantic.drain();
    expect((await s.rows()).length).toBe(1);
    s.fetchFn.mockClear();
    expect((await s.req("POST", `/api/companies/${s.company}/wiki-semantic/reindex`)).statusCode).toBe(202);
    await s.semantic.drain();
    expect(s.fetchFn).not.toHaveBeenCalled();
  });

  it("shows how far indexing has got, tests the provider, and keeps the last error until it works again", async () => {
    const s = await setup();
    const view = async () => (await s.req("GET", `/api/companies/${s.company}/wiki-semantic`)).json() as { status: { pages: number; indexed: number; lastError: { message: string } | null } };
    const test = async () => (await s.req("POST", `/api/companies/${s.company}/wiki-semantic/test`)).json() as { ok: boolean; message: string };
    expect(await test()).toMatchObject({ ok: false, message: expect.stringContaining("is off") });
    await s.write("Notes", "## Draft\nnot embedded while off");
    await s.settings();
    await s.semantic.drain();
    await s.write("Security", "## Login\nlogin steps");
    expect((await view()).status).toEqual({ pages: 2, indexed: 2, lastError: null });
    expect(await test()).toEqual({ ok: true, message: "Working: google/gemini-embedding-001 returned a 768-number embedding." });

    s.failing.on = true;
    const failed = await test();
    expect(failed).toEqual({ ok: false, message: "Not working: the embeddings provider answered 500." });
    expect((await view()).status.lastError?.message).toBe("the embeddings provider answered 500");
    expect(JSON.stringify(await view())).not.toContain(KEY);

    s.failing.on = false;
    await s.write("Security", "## Login\nlogin steps changed");
    expect((await view()).status.lastError).toBeNull();
  });

  it("records each embedding call as a cost against the key's funding source, priced from the price list (BOS-3334)", async () => {
    const s = await setup();
    // A funding source that holds the embeddings key, so the call's cost has somewhere to go.
    const { fundingSources, costEvents } = await import("../src/db/schema.js");
    const [source] = await s.db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter", secretId: s.secretId }).returning();
    await s.settings();
    await s.write("Security", "## Authentication\nusers prove who they are with a password");
    await s.bossCosts.flush();
    const rows = await s.db.select().from(costEvents);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.caller === "wiki_embeddings")).toBe(true);
    expect(rows.every((r) => r.fundingSourceId === source!.id)).toBe(true);
    // gemini-embedding-001 is $0.15 per million input tokens, so a call's cost is its input tokens × 0.15 micro-dollars.
    expect(rows.every((r) => r.costMicros === Math.round((r.inputTokens ?? 0) * 0.15))).toBe(true);
    // The key never appears in anything recorded.
    expect(JSON.stringify(rows)).not.toContain(KEY);
  });

  it("uses the provider's own cost figure when its reply gives one (BOS-3334)", async () => {
    const s = await setup();
    const { fundingSources, costEvents } = await import("../src/db/schema.js");
    const [source] = await s.db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter", secretId: s.secretId }).returning();
    // An OpenRouter reply that reports its own charge.
    s.fetchFn.mockImplementation((async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: body.input.map((text, index) => ({ index, embedding: fakeVector(text) })), usage: { prompt_tokens: 1000, cost: 0.00025 } });
    }) as unknown as typeof s.fetchFn);
    await s.settings();
    await s.write("Security", "## Login\nlogin steps");
    await s.bossCosts.flush();
    const rows = await s.db.select().from(costEvents);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.fundingSourceId === source!.id)).toBe(true);
    // 0.00025 dollars is 250 micro-dollars, the provider's figure, not the price list's (1000 × 0.15 = 150).
    expect(rows.every((r) => r.costMicros === 250)).toBe(true);
    expect(rows.every((r) => r.inputTokens === 1000)).toBe(true);
  });

  it("starts recording once a funding source is added, after embeds that had none (BOS-3334 review)", async () => {
    const s = await setup();
    const { fundingSources, costEvents } = await import("../src/db/schema.js");
    await s.settings();
    // The owner turned on wiki search before adding the key as a funding source: these calls have nowhere to go.
    await s.write("Security", "## Login\nlogin steps");
    await s.bossCosts.flush();
    expect(await s.db.select().from(costEvents)).toHaveLength(0);
    // Adding the source later must take effect without a restart: a "no source" is never cached.
    const [source] = await s.db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter", secretId: s.secretId }).returning();
    await s.write("Security", "## Login\nlogin steps changed");
    await s.bossCosts.flush();
    const rows = await s.db.select().from(costEvents);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.fundingSourceId === source!.id)).toBe(true);
  });

  it("records tokens and no guessed cost for an embedding model with no known price (BOS-3334)", async () => {
    const s = await setup();
    const { fundingSources, costEvents } = await import("../src/db/schema.js");
    await s.db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter", secretId: s.secretId });
    await s.settings({ model: "some-vendor/mystery-embed" });
    await s.write("Security", "## Login\nlogin steps");
    await s.bossCosts.flush();
    const rows = await s.db.select().from(costEvents);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.costMicros === 0)).toBe(true);
    expect(rows.every((r) => (r.inputTokens ?? 0) > 0)).toBe(true);
  });
});
