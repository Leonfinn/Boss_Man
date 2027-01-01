// BOS-3485: each provider's published price list is read by its header names, and a page that changed shape fails loudly.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FUNDING_PROVIDERS, PRICE_SOURCE_PROVIDERS } from "@boss-man/shared";
import { bedrockRegionalSource, fetchPage, parseAnthropicPricing, parseLiteLlm, parseOllamaPricing, parseOpenRouterModels, PriceSourceError, sourcesFor } from "../src/services/price-sources.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/price-sources/${name}`, import.meta.url), "utf8");
const byKey = (rows: Array<{ key: string }>, key: string) => rows.find((r) => r.key === key);

it("reports a malformed Bedrock catalogue without echoing its body", () => {
  const source = bedrockRegionalSource("arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-micro-v1:0")!;
  expect(() => source.parse("invalid sample from upstream")).toThrow(/^AWS did not return a regional Bedrock price list$/);
});

describe("Ollama's price table", () => {
  const rows = parseOllamaPricing(fixture("ollama-pricing.html"));

  it("reads input, cached input and output by the header names", () => {
    expect(byKey(rows, "kimi-k3.1-pro")).toEqual({ key: "kimi-k3.1-pro", input: 2, output: 10, cacheRead: 0.2, cacheWrite: null });
    expect(byKey(rows, "glm-5.4")).toMatchObject({ input: 1.4, output: 4.4, cacheRead: 0.26 });
    expect(byKey(rows, "ergo")).toMatchObject({ input: 1.1, output: 3.3 });
  });

  it("leaves out an off-peak row and a row with no stated output price (nothing is guessed)", () => {
    expect(rows.map((r) => r.key)).not.toContain("deepseek-v4.1-flash (off-peak)");
    expect(byKey(rows, "deepseek-v4.1-flash")).toMatchObject({ input: 0.3, output: 1.2 });
    expect(byKey(rows, "clef")).toBeUndefined();
  });

  it("fails loudly when the table is gone or has other columns", () => {
    expect(() => parseOllamaPricing("<html><body><p>Pricing moved</p></body></html>")).toThrow(PriceSourceError);
    const renamed = fixture("ollama-pricing.html").replace("<th>Model</th>", "<th>Name</th>");
    expect(() => parseOllamaPricing(renamed)).toThrow(/changed shape/);
  });

  it("does not take the columns by position: a reordered table reads the same", () => {
    const html = `<table><tr><th>Output</th><th>Model</th><th>Input</th></tr>${["a", "b", "c", "d", "e"].map((m) => `<tr><td>$9.00</td><td>${m}</td><td>$3.00</td></tr>`).join("")}</table>`;
    expect(byKey(parseOllamaPricing(html), "c")).toMatchObject({ input: 3, output: 9, cacheRead: null });
  });
});

describe("OpenRouter's model list", () => {
  const entry = (id: string, prompt: string, completion: string, extra: Record<string, string> = {}) => ({ id, pricing: { prompt, completion, ...extra } });
  const body = JSON.stringify({
    data: [
      entry("moonshotai/kimi-k3.1-pro", "0.000000253", "0.0000081", { input_cache_read: "0.00000018" }),
      entry("anthropic/claude-sonnet-5.5", "0.000002", "0.00001", { input_cache_read: "0.0000001", input_cache_write: "0.0000025" }),
      entry("vendor/free-model:free", "0", "0"),
      entry("openrouter/auto", "-1", "-1"),
      entry("a/b", "0.000001", "0.000002"),
      entry("c/d", "0.000001", "0.000002"),
    ],
  });

  it("turns a price per token into dollars per million, with the cache prices", () => {
    const rows = parseOpenRouterModels(body);
    expect(byKey(rows, "moonshotai/kimi-k3.1-pro")).toEqual({ key: "moonshotai/kimi-k3.1-pro", input: 0.253, output: 8.1, cacheRead: 0.18, cacheWrite: null });
    expect(byKey(rows, "anthropic/claude-sonnet-5.5")).toMatchObject({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
  });

  it("keeps a genuinely free model at $0 and drops the router marker -1", () => {
    const rows = parseOpenRouterModels(body);
    expect(byKey(rows, "vendor/free-model:free")).toMatchObject({ input: 0, output: 0 });
    expect(byKey(rows, "openrouter/auto")).toBeUndefined();
  });

  it("fails loudly on a list that is not the expected shape", () => {
    expect(() => parseOpenRouterModels("<html>")).toThrow(PriceSourceError);
    expect(() => parseOpenRouterModels(JSON.stringify({ models: [] }))).toThrow(PriceSourceError);
  });
});

describe("Anthropic's pricing page", () => {
  const rows = parseAnthropicPricing(fixture("anthropic-pricing.md"));

  it("reads each model's input, cache write, cache read and output, under the one key the run's model id also gets", () => {
    expect(byKey(rows, "opus-5-5")).toEqual({ key: "opus-5-5", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
    expect(byKey(rows, "sonnet-5-5")).toMatchObject({ input: 2, output: 10 });
    expect(byKey(rows, "fable-5-2")).toMatchObject({ input: 8, output: 40 });
  });

  it("drops a link note after the name, splits a row that names two models, and ignores the batch table", () => {
    expect(byKey(rows, "mythos-5-2")).toMatchObject({ input: 8, output: 40 });
    expect(rows.filter((r) => r.key === "opus-5-5")).toHaveLength(1);
  });

  it("fails loudly when the table is gone", () => {
    expect(() => parseAnthropicPricing("# Pricing\n\nSee the console.")).toThrow(/changed shape/);
  });
});

describe("the LiteLLM catalogue (the next-best source)", () => {
  const body = JSON.stringify({
    sample_spec: { litellm_provider: "x" },
    "gpt-5": { litellm_provider: "openai", input_cost_per_token: 1.25e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1.25e-7 },
    "gpt-5-mini": { litellm_provider: "openai", input_cost_per_token: 2.5e-7, output_cost_per_token: 2e-6 },
    "gpt-5-nano": { litellm_provider: "openai", input_cost_per_token: 5e-8, output_cost_per_token: 4e-7 },
    "bedrock/something": { litellm_provider: "bedrock", input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
  });

  it("reads only the rows of the provider asked for", () => {
    const rows = parseLiteLlm("openai", "openai")(body);
    expect(rows.map((r) => r.key).sort()).toEqual(["gpt-5", "gpt-5-mini", "gpt-5-nano"]);
    expect(byKey(rows, "gpt-5")).toMatchObject({ input: 1.25, output: 10, cacheRead: 0.125 });
  });

  it("says OpenAI's source is the community catalogue, not its own page", () => {
    expect(sourcesFor("openai").map((s) => s.kind)).toEqual(["community catalogue"]);
    expect(sourcesFor("anthropic").map((s) => s.kind)).toEqual(["own page", "community catalogue"]);
    expect(sourcesFor("bedrock")).toEqual([]);
  });

  it("agrees with the list the pre-approval warning uses: every funding provider with a source, and no other", () => {
    for (const provider of FUNDING_PROVIDERS) expect([provider, sourcesFor(provider).length > 0]).toEqual([provider, PRICE_SOURCE_PROVIDERS.includes(provider)]);
  });
});

describe("reading a page", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("returns the body of the page that was asked for", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<table/>")));
    await expect(fetchPage("https://ollama.com/pricing")).resolves.toBe("<table/>");
  });

  it("never requests the address a redirect names", async () => {
    const asked: string[] = [];
    // A stand-in that behaves as fetch does: it goes on to the named address unless told not to follow.
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      asked.push(url);
      if (url !== "https://ollama.com/pricing") return new Response("<table/>");
      const redirect = new Response(null, { status: 302, headers: { location: "http://192.0.2.1/inside" } });
      if (init?.redirect === "manual") return redirect;
      asked.push(redirect.headers.get("location")!);
      return new Response("<table/>");
    }));
    await expect(fetchPage("https://ollama.com/pricing")).rejects.toThrow(/another address/);
    expect(asked).toEqual(["https://ollama.com/pricing"]);
  });

  it("refuses a plain-http address and an error status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 503 })));
    await expect(fetchPage("http://ollama.com/pricing")).rejects.toThrow(/not https/);
    await expect(fetchPage("https://ollama.com/pricing")).rejects.toThrow(/answered 503/);
  });

  it("stops reading an answer that passes the size limit, without taking the rest", async () => {
    let sent = 0;
    let cancelled = false;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
      pull: (c) => {
        sent++;
        c.enqueue(new Uint8Array(1024));
      },
      cancel: () => {
        cancelled = true;
      },
    }))));
    await expect(fetchPage("https://ollama.com/pricing", 4096)).rejects.toThrow(/more than a price list/);
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(10);
  });

  it("reads a page of unclosed tags in one pass", () => {
    // Quadratic matching over this takes minutes, so the test's own time limit still catches it.
    expect(() => parseOllamaPricing("<table><tr><td>".repeat(60_000))).toThrow(PriceSourceError);
  });

  it("says a host could not be reached, with its name, when the network fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("getaddrinfo ENOTFOUND"); }));
    await expect(fetchPage("https://ollama.com/pricing")).rejects.toThrow(/ollama\.com could not be reached/);
  });
});
