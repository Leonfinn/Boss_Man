// BOS-1866: the list-price table and the band a recorded cost must sit in.
import { describe, expect, it } from "vitest";
import { checkRunCost, embeddingPriceFor, expectedCostMicros, fetchedListPrice, hasListPrice, listPriceFor, PRICE_SOURCE_PROVIDERS, priceKey, priceProviderOf, recordsPlanCost, standardCostMicros, unpricedModelWarning } from "../src/list-price.js";

const M = 1_000_000;

describe("listPriceFor", () => {
  it("knows current model ids, with or without a provider prefix", () => {
    expect(listPriceFor("claude-sonnet-5-5")?.input).toEqual({ lo: 2, hi: 2 });
    expect(listPriceFor("anthropic/claude-opus-5-5")?.output).toEqual({ lo: 20, hi: 20 });
    expect(listPriceFor("claude-opus-4-1")?.input).toEqual({ lo: 15, hi: 15 });
    expect(listPriceFor("claude-opus-4-8")?.input).toEqual({ lo: 5, hi: 5 });
    expect(listPriceFor("claude-fable-5-1")?.output).toEqual({ lo: 50, hi: 50 });
  });
  // BOS-3208: Fable 5.2 is $8/$40 and Fable 5.1 is $10/$50 (Anthropic's pricing page, read 1 Dec 2026).
  it("prices Fable 5.2 at $8/$40, Fable 5.1 at $10/$50, and the bare alias as the range", () => {
    expect(listPriceFor("claude-fable-5-2")).toEqual({ input: { lo: 8, hi: 8 }, output: { lo: 40, hi: 40 } });
    expect(listPriceFor("claude-fable-5-1")).toEqual({ input: { lo: 10, hi: 10 }, output: { lo: 50, hi: 50 } });
    expect(listPriceFor("fable")).toEqual({ input: { lo: 8, hi: 10 }, output: { lo: 40, hi: 50 } });
  });
  // BOS-3286: the rows the flagged Opus and Sonnet runs price against, checked against the same page. If any of these
  // drifts, a run costed correctly at the provider's price would be flagged (or a wrong one would pass).
  it("prices the current Opus and Sonnet rows as the page does", () => {
    expect(listPriceFor("claude-opus-5-5")).toEqual({ input: { lo: 4, hi: 4 }, output: { lo: 20, hi: 20 } });
    expect(listPriceFor("claude-opus-5")).toEqual({ input: { lo: 5, hi: 5 }, output: { lo: 25, hi: 25 } });
    expect(listPriceFor("claude-sonnet-5")).toEqual({ input: { lo: 2, hi: 2 }, output: { lo: 10, hi: 10 } });
    expect(listPriceFor("claude-sonnet-5-5")).toEqual({ input: { lo: 2, hi: 2 }, output: { lo: 10, hi: 10 } });
    expect(listPriceFor("claude-sonnet-4-6")).toEqual({ input: { lo: 3, hi: 3 }, output: { lo: 15, hi: 15 } });
  });
  it("gives a bare alias the range of the family", () => {
    expect(listPriceFor("opus")?.input).toEqual({ lo: 4, hi: 5 });
  });
  it("has no price for other providers' models or none at all", () => {
    expect(listPriceFor("qwen3:8b")).toBeNull();
    expect(listPriceFor("default")).toBeNull();
    expect(listPriceFor(null)).toBeNull();
  });
});

describe("checkRunCost", () => {
  const tokens = { input: M, output: 100_000, cacheRead: 0, cacheWrite: 0 }; // sonnet 5.5: $3.00
  it("accepts a figure at list price and one within the band", () => {
    expect(expectedCostMicros("claude-sonnet-5-5", tokens)).toEqual({ lo: 3 * M, hi: 3 * M });
    expect(checkRunCost("claude-sonnet-5-5", tokens, 3 * M).status).toBe("ok");
    expect(checkRunCost("claude-sonnet-5-5", tokens, 5 * M).status).toBe("ok");
  });
  it("flags a figure over twice, or under half, of what the tokens cost", () => {
    expect(checkRunCost("claude-sonnet-5-5", tokens, 24 * M).status).toBe("out_of_band");
    expect(checkRunCost("claude-sonnet-5-5", tokens, 1 * M).status).toBe("out_of_band");
  });
  it("counts cache tokens inside a range, so heavy cache use is not flagged", () => {
    const heavy = { input: 10_000, output: 5_000, cacheRead: 5 * M, cacheWrite: 200_000 };
    const e = expectedCostMicros("claude-sonnet-5-5", heavy)!;
    expect(e.hi).toBeGreaterThan(e.lo);
    expect(checkRunCost("claude-sonnet-5-5", heavy, e.hi).status).toBe("ok");
  });
  // BOS-3286: a long, cache-heavy agent run (most input is cache reads) costed correctly at the provider's own price
  // must sit inside the band. If the table or the cache multipliers were wrong, these would flag — and that is exactly
  // the false flag the flagged Fable/Opus rows were checked against.
  it("does not flag a long cache-heavy run costed correctly at Fable 5.2 or Opus 5.5 list price", () => {
    const long = { input: 50_000, output: 30_000, cacheRead: 2 * M, cacheWrite: 200_000 };
    // Fable 5.2 at $8/$40, cache read 0.025x, 5-minute cache write 1.25x: $4.00.
    expect(checkRunCost("claude-fable-5-2", long, 4 * M).status).toBe("ok");
    // Opus 5.5 at $4/$20, cache read 0.05x: $2.20.
    expect(checkRunCost("claude-opus-5-5", long, 2_200_000).status).toBe("ok");
  });
  it("skips, with a reason, what it cannot judge", () => {
    expect(checkRunCost("qwen3:8b", tokens, 24 * M)).toEqual({ status: "skipped", reason: "no_list_price" });
    expect(checkRunCost("claude-sonnet-5-5", tokens, 0)).toEqual({ status: "skipped", reason: "no_recorded_cost" });
    expect(checkRunCost("claude-sonnet-5-5", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 5 * M)).toEqual({ status: "skipped", reason: "no_tokens" });
    expect(checkRunCost("claude-sonnet-5-5", { input: 100, output: 100, cacheRead: 0, cacheWrite: 0 }, 10_000)).toEqual({ status: "skipped", reason: "too_small" });
  });
  it("calls a run with no tokens 'no tokens' whatever its model's price, so it is never stored as unpriced (BOS-3970)", () => {
    const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    // Zero tokens on a model with no price: costs nothing, so "no tokens", not "no price" (the bug that left it counted).
    expect(checkRunCost("qwen3:8b", none, 0)).toEqual({ status: "skipped", reason: "no_tokens" });
    // Zero tokens on a priced model with nothing recorded: still "no tokens", not "no cost recorded".
    expect(checkRunCost("claude-sonnet-5-5", none, 0)).toEqual({ status: "skipped", reason: "no_tokens" });
  });
});

describe("standardCostMicros (BOS-3312)", () => {
  const M = 1_000_000;
  it("prices a run at the standard cache rates (read 0.1x, 5-minute write 1.25x), one figure", () => {
    // Opus 4.5 $5/$25: 38 in, 6252 out, 905,101 read, 62,144 written = about $1.00 (the BOS-3290 run).
    expect(standardCostMicros("claude-opus-4-5", { input: 38, output: 6_252, cacheRead: 905_101, cacheWrite: 62_144 })).toBe(997_441);
    // Sonnet 5.5 $2/$10 with 1M in and 100k out, no cache: $3.00.
    expect(standardCostMicros("claude-sonnet-5-5", { input: M, output: 100_000, cacheRead: 0, cacheWrite: 0 })).toBe(3 * M);
  });
  it("takes a bare alias range at its top, the current rate of the family", () => {
    // Bare "opus": $4/$20 to $5/$25, taken at $5/$25.
    expect(standardCostMicros("opus", { input: M, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(5 * M);
  });
  it("is null for a model with no list price", () => {
    expect(standardCostMicros("qwen3:8b", { input: M, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
    expect(standardCostMicros(null, { input: M, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  });
});

// BOS-3208: only a model this table prices may have its recorded figure counted as plan use.
describe("hasListPrice", () => {
  it("is true for Claude models and false for other providers'", () => {
    expect(hasListPrice("claude-sonnet-5-5")).toBe(true);
    expect(hasListPrice("anthropic/claude-opus-5-5")).toBe(true);
    expect(hasListPrice("claude-fable-5-2")).toBe(true);
    expect(hasListPrice("synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBe(false);
    expect(hasListPrice("kimi-k2-thinking")).toBe(false);
    expect(hasListPrice("ollama/moonshotai/Kimi-K2")).toBe(false);
    expect(hasListPrice(null)).toBe(false);
  });
  // BOS-3377: an Ollama Cloud model is priced by Ollama's own table, but only on an Ollama run: a bare name of the same
  // model may be a local Ollama one, which costs nothing on a bill.
  it("knows an Ollama Cloud model's price only when the provider says it is Ollama's", () => {
    expect(hasListPrice("ollama/kimi-k3.1-pro")).toBe(true);
    expect(hasListPrice("ollama/kimi-k3.1-pro", "ollama")).toBe(true);
    expect(hasListPrice("kimi-k3.1-pro", "ollama")).toBe(true);
    // The bare name with no Ollama provider is a local model: not priced.
    expect(hasListPrice("kimi-k3.1-pro")).toBe(false);
    // A cloud model Ollama added after this table's date is unpriced, never guessed.
    expect(hasListPrice("ollama/brand-new-model", "ollama")).toBe(false);
  });
  // BOS-3377 review: the owner's agents launch Ollama Cloud as "ollama-cloud/<model>" (Credentials.tsx), and the runner
  // sends no provider, so this prefix alone must prove the model is Ollama Cloud's.
  it("knows a priced ollama-cloud/<model> name with no provider given", () => {
    expect(hasListPrice("ollama-cloud/kimi-k3.1-pro")).toBe(true);
    expect(hasListPrice("ollama-cloud/kimi-k3.1-pro", "ollama")).toBe(true);
    expect(hasListPrice("ollama-cloud/brand-new-model")).toBe(false);
  });
});

// BOS-3208 review: whether to drop a run's cost is decided by its provider, not by whether the (Anthropic-only) table
// prices the model — else a Codex plan run on gpt-* would record nothing. only the Synthetic and Ollama Cloud guesses go.
describe("recordsPlanCost", () => {
  it("drops Synthetic and an unpriced Ollama Cloud model; a priced Ollama model, Claude, Codex/OpenAI and unknown providers keep theirs", () => {
    expect(recordsPlanCost("synthetic", "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBe(false);
    expect(recordsPlanCost("synthetic", "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBe(false);
    // An Ollama model this table does not price is still the adapter's guess: dropped, as before.
    expect(recordsPlanCost(null, "ollama/moonshotai/Kimi-K2")).toBe(false);
    expect(recordsPlanCost("ollama", "Kimi-K2-Thinking")).toBe(false);
    // BOS-3377: an Ollama Cloud model the table now prices keeps the adapter's real figure.
    expect(recordsPlanCost("ollama", "ollama/kimi-k3.1-pro")).toBe(true);
    expect(recordsPlanCost(null, "ollama/kimi-k3.1-pro")).toBe(true);
    // BOS-3377 review: the runner sends no provider and Freddy's runs are named "ollama-cloud/<model>".
    expect(recordsPlanCost(null, "ollama-cloud/kimi-k3.1-pro")).toBe(true);
    expect(recordsPlanCost("ollama", "ollama-cloud/kimi-k3.1-pro")).toBe(true);
    expect(recordsPlanCost(null, "ollama-cloud/brand-new-model")).toBe(false);
    // Claude: its figure is kept.
    expect(recordsPlanCost("anthropic", "claude-sonnet-5-5")).toBe(true);
    // A Codex plan run on a gpt-* model, which the table does not price, is still real cost.
    expect(recordsPlanCost("openai", "gpt-5")).toBe(true);
    // An unknown provider or a null model keeps its figure (agreeing with the runner, which still sends it).
    expect(recordsPlanCost(undefined, "qwen3:8b")).toBe(true);
    expect(recordsPlanCost("anthropic", null)).toBe(true);
    expect(recordsPlanCost(null, null)).toBe(true);
  });
});

// BOS-3334: embedding models have their own input price, for the cost Boss Man's own meaning-search embeddings record.
describe("embeddingPriceFor", () => {
  it("prices the two embedding families Boss Man can be set up on, by model id after any provider prefix", () => {
    expect(embeddingPriceFor("google/gemini-embedding-001")).toBe(0.15);
    expect(embeddingPriceFor("text-embedding-3-small")).toBe(0.02);
    expect(embeddingPriceFor("text-embedding-3-large")).toBe(0.13);
    // A chat model or an unknown embedding model has no embedding price: its call is recorded with tokens and no cost.
    expect(embeddingPriceFor("some/model")).toBeNull();
    expect(embeddingPriceFor(null)).toBeNull();
  });
});

// BOS-3377: Ollama Cloud's published prices (ollama.com/pricing, read 2 Dec 2026), per million tokens, with the
// published cached-input price in place of Claude's multiplier and no cache-write price.
describe("Ollama Cloud prices", () => {
  it("prices a priced Ollama Cloud model, by the prefixed or the bare name on an Ollama run", () => {
    expect(listPriceFor("ollama/kimi-k3.1-pro")).toBeNull();
    expect(expectedCostMicros("ollama/kimi-k3.1-pro", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toEqual({ lo: 0, hi: 0 });
    expect(expectedCostMicros("kimi-k3.1-pro", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, "ollama")).toEqual({ lo: 0, hi: 0 });
    // 1M in at $2.00 and 200k out at $10.00 = $4.00.
    expect(standardCostMicros("ollama/kimi-k3.1-pro", { input: M, output: 200_000, cacheRead: 0, cacheWrite: 0 })).toBe(4 * M);
    // BOS-3377 review: the owner's own name for it, "ollama-cloud/<model>", prices the same with no provider given.
    expect(standardCostMicros("ollama-cloud/kimi-k3.1-pro", { input: M, output: 200_000, cacheRead: 0, cacheWrite: 0 })).toBe(4 * M);
    // Cached input uses Ollama's own $0.20 per million, not Claude's 0.1x of $2.00 ($0.20 — the same here, so also
    // check a model where they differ: deepseek-v4.1-flash $0.30 in, $0.006 cached, 0.1x would be $0.03).
    expect(standardCostMicros("ollama/deepseek-v4.1-flash", { input: 0, output: 0, cacheRead: M, cacheWrite: 0 })).toBe(6_000);
    // 1M in at $0.30 + 1M out at $1.20 = $1.50.
    expect(standardCostMicros("deepseek-v4.1-flash", { input: M, output: M, cacheRead: 0, cacheWrite: 0 }, "ollama")).toBe(1_500_000);
  });
  it("prices ollama-cloud/glm-5.4 from Ollama's table (BOS-3970: ollama.com/pricing, read 7 Dec 2026)", () => {
    // $1.40 in / $0.26 cached in / $4.40 out per million tokens. 1M in + 1M out = $5.80.
    expect(standardCostMicros("ollama-cloud/glm-5.4", { input: M, output: M, cacheRead: 0, cacheWrite: 0 })).toBe(5_800_000);
    expect(standardCostMicros("glm-5.4", { input: 0, output: 0, cacheRead: M, cacheWrite: 0 }, "ollama")).toBe(260_000);
    expect(hasListPrice("ollama-cloud/glm-5.4")).toBe(true);
  });
  it("gives a local Ollama model of the same bare name no price, and no price for a model Ollama added later", () => {
    expect(expectedCostMicros("kimi-k3.1-pro", { input: M, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
    expect(expectedCostMicros("qwen3:8b", { input: M, output: 0, cacheRead: 0, cacheWrite: 0 }, "ollama")).toBeNull();
    expect(standardCostMicros("ollama/brand-new-model", { input: M, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  });
  it("checks a correctly priced Ollama run as ok and a wildly wrong one as out of band", () => {
    const t = { input: M, output: 100_000, cacheRead: 0, cacheWrite: 0 }; // kimi-k3.1-pro: $2.00 + $1.00 = $3.00
    expect(checkRunCost("ollama/kimi-k3.1-pro", t, 3 * M).status).toBe("ok");
    expect(checkRunCost("ollama/kimi-k3.1-pro", t, 30 * M).status).toBe("out_of_band");
    // A model with no Ollama price is skipped with the reason, never flagged (BOS-3208).
    expect(checkRunCost("qwen3:8b", t, 24 * M, "ollama")).toEqual({ status: "skipped", reason: "no_list_price" });
  });
});

describe("unpricedModelWarning (BOS-3384)", () => {
  const line = "Your provider still charges for this model, but Boss Man has no price for this model: its cost won't be counted, so spending limits cannot count it.";
  const lookedUp = "Boss Man has no price for this model yet. When an agent runs on it, Boss Man looks for the price in a published price list, then counts the cost, earlier runs included. If the list doesn't show the model, the cost isn't counted and spending limits can't include it.";
  it("warns for an unpriced model on a source measured in dollars", () => {
    // BOS-3377 priced Ollama Cloud's models, so an Ollama-prefixed model is no longer the unpriced example; a
    // Synthetic model has no first-party price and stays unpriced.
    for (const kind of ["api_credit", "api_payg", "usage_credits"]) expect(unpricedModelWarning(kind, "synthetic/kimi-k3.1-pro")).toBe(line);
  });
  it("stays quiet on a subscription, no source, no model, or a priced model", () => {
    expect(unpricedModelWarning("subscription", "kimi-k3.1-pro")).toBeNull();
    expect(unpricedModelWarning(undefined, "kimi-k3.1-pro")).toBeNull();
    expect(unpricedModelWarning("api_payg", "")).toBeNull();
    expect(unpricedModelWarning("api_payg", "default")).toBeNull();
    expect(unpricedModelWarning("api_payg", "claude-opus-4-5")).toBeNull();
    // An Ollama-prefixed model is priced by Ollama's table (BOS-3377), so it warns on no dollar source.
    expect(unpricedModelWarning("api_payg", "ollama/kimi-k3.1-pro")).toBeNull();
  });
  it("uses the funding provider, as the card and forms do (BOS-3377)", () => {
    // A bare Ollama name on an Ollama account is priced; on another account it is not (a local Ollama costs nothing).
    expect(unpricedModelWarning("api_payg", "kimi-k3.1-pro", "ollama")).toBeNull();
    // BOS-3485: OpenAI has a price list Boss Man reads, so the warning says the price is read when the model first runs.
    expect(unpricedModelWarning("api_payg", "kimi-k3.1-pro", "openai")).toBe(lookedUp);
    expect(unpricedModelWarning("api_payg", "synthetic/kimi-k3.1-pro", "synthetic")).toBe(line);
  });
  it("says the cost won't be counted only where no published price list can be read (BOS-3485)", () => {
    for (const provider of ["bedrock", "foundry", "gateway"]) expect(unpricedModelWarning("api_payg", "acme-large", provider)).toBe(line);
    for (const provider of PRICE_SOURCE_PROVIDERS) expect(unpricedModelWarning("api_payg", "acme-large", provider)).toBe(lookedUp);
  });
  it("is quiet for a model the built-in list lacks once its price was read (BOS-3485)", () => {
    expect(unpricedModelWarning("api_payg", "ollama-cloud/ergo:cloud", "ollama", ["ollama/ergo"])).toBeNull();
    expect(unpricedModelWarning("api_payg", "ergo", "ollama", [])).toBe(lookedUp);
    // Another provider's price for the same name doesn't count.
    expect(unpricedModelWarning("api_payg", "ergo", "openrouter", ["ollama/ergo"])).toBe(lookedUp);
  });
});

describe("a fetched price (BOS-3485)", () => {
  const t = { input: M, output: 100_000, cacheRead: 200_000, cacheWrite: 0 };
  const ergo = fetchedListPrice({ input: 1.1, output: 3.3, cacheRead: 0.033, cacheWrite: null });

  it("prices a model the built-in list lacks, on every cost function that takes it", () => {
    expect(hasListPrice("ollama-cloud/ergo", "ollama")).toBe(false);
    expect(hasListPrice("ollama-cloud/ergo", "ollama", ergo)).toBe(true);
    // 1M in at $1.10 + 100k out at $3.30 + 200k cached at $0.033 = $1.4366
    expect(standardCostMicros("ollama-cloud/ergo", t, "ollama", ergo)).toBe(1_436_600);
    expect(expectedCostMicros("ollama-cloud/ergo", t, "ollama", ergo)).toEqual({ lo: 1_436_600, hi: 1_436_600 });
    expect(checkRunCost("ollama-cloud/ergo", t, 1_436_600, "ollama", ergo).status).toBe("ok");
    expect(checkRunCost("ollama-cloud/ergo", t, 1_436_600, "ollama").status).toBe("skipped");
  });

  it("wins over the built-in list for the same model, and the built-in list is the fallback without one", () => {
    const moved = fetchedListPrice({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: null });
    expect(standardCostMicros("ollama-cloud/kimi-k3.1-pro", { input: M, output: 0, cacheRead: 0, cacheWrite: 0 }, "ollama", moved)).toBe(4 * M);
    expect(standardCostMicros("ollama-cloud/kimi-k3.1-pro", { input: M, output: 0, cacheRead: 0, cacheWrite: 0 }, "ollama")).toBe(2 * M);
    expect(standardCostMicros("ollama-cloud/kimi-k3.1-pro", { input: M, output: 0, cacheRead: 0, cacheWrite: 0 }, "ollama", null)).toBe(2 * M);
  });

  it("uses a published cache-write price when the source has one (OpenRouter, Anthropic)", () => {
    const withWrite = fetchedListPrice({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
    expect(standardCostMicros("x-model", { input: 0, output: 0, cacheRead: 0, cacheWrite: M }, "openrouter", withWrite)).toBe(5 * M);
  });

  it("gives one key to a run's model id and the provider's own name for it", () => {
    expect(priceKey("ollama", "ollama-cloud/kimi-k3.1-pro")).toBe("kimi-k3.1-pro");
    expect(priceKey("ollama", "kimi-k3.1-pro:cloud")).toBe("kimi-k3.1-pro");
    expect(priceKey("ollama", "Kimi-K3.1-Pro")).toBe("kimi-k3.1-pro");
    expect(priceKey("openrouter", "moonshotai/kimi-k3.1-pro")).toBe("moonshotai/kimi-k3.1-pro");
    expect(priceKey("openrouter", "openrouter/moonshotai/kimi-k3.1-pro")).toBe("moonshotai/kimi-k3.1-pro");
    for (const name of ["claude-opus-5-5-20261001", "claude-opus-5.5", "Claude Opus 5.5", "anthropic/claude-opus-5-5"]) expect(priceKey("anthropic", name)).toBe("opus-5-5");
    expect(priceKey("openai", "openai/gpt-5")).toBe("gpt-5");
  });

  it("says which provider's list prices a run: an Ollama prefix proves Ollama, else the funding provider", () => {
    expect(priceProviderOf("openrouter", "ollama-cloud/kimi-k3.1-pro")).toBe("ollama");
    expect(priceProviderOf("openrouter", "moonshotai/kimi-k3.1-pro")).toBe("openrouter");
    expect(priceProviderOf(null, "kimi-k3.1-pro")).toBeNull();
    expect(priceProviderOf("ollama", "kimi-k3.1-pro")).toBe("ollama");
  });
});
