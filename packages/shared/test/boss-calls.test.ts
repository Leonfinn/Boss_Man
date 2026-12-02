// BOS-3334: reading a provider's own cost and tokens from its reply, and the caller labels the Funding page shows.
import { describe, expect, it } from "vitest";
import { bossCallerLabel, embeddingMicros, providerCostMicros, providerTokens } from "../src/boss-calls.js";

describe("providerCostMicros", () => {
  it("reads OpenRouter's cost in dollars as micro-dollars, with its tokens", () => {
    expect(providerCostMicros({ usage: { prompt_tokens: 900, completion_tokens: 100, cost: 0.0012 } })).toEqual({ micros: 1_200, tokens: { input: 900, output: 100 } });
  });

  it("reads OpenAI's input/output tokens, but has no money when the reply gives none", () => {
    expect(providerCostMicros({ usage: { prompt_tokens: 5, completion_tokens: 7 } })).toBeNull();
    expect(providerTokens({ usage: { prompt_tokens: 5, completion_tokens: 7 } })).toEqual({ input: 5, output: 7 });
  });

  it("has nothing for a reply with no usage block (Anthropic embeddings)", () => {
    expect(providerCostMicros({ data: [] })).toBeNull();
    expect(providerTokens({ data: [] })).toBeNull();
    expect(providerCostMicros(null)).toBeNull();
  });
});

describe("bossCallerLabel", () => {
  it("names the caller, and passes an unknown one through", () => {
    expect(bossCallerLabel("wiki_embeddings")).toBe("Wiki search embeddings");
    expect(bossCallerLabel("second_opinion")).toBe("Permission second opinion");
    expect(bossCallerLabel("something_else")).toBe("something_else");
    expect(bossCallerLabel(null)).toBeNull();
  });
});

describe("embeddingMicros", () => {
  it("prices input tokens at the per-million rate as micro-dollars", () => {
    // 4,000 tokens at $0.15 per million is 600 micro-dollars.
    expect(embeddingMicros(4_000, 0.15)).toBe(600);
  });
});
