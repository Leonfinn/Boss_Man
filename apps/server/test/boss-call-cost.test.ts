// BOS-3399: the batched boss-call cost limits and bossCallCost's provider-first, then price-list, pricing
// (BOS-3334). The buffering service beside them (bossCostService) needs the database and is tested elsewhere.
import { describe, expect, it } from "vitest";
import { BOSS_CALL_BATCH, BOSS_CALL_FLUSH_MS, BOSS_CALL_SOURCE_TTL_MS, bossCallCost } from "../src/services/boss-cost.js";
import type { BossCall } from "../src/services/boss-cost.js";

const call = (over: Partial<BossCall> = {}): BossCall => ({ companyId: "c1", caller: "wiki_embeddings", model: null, ...over });

describe("boss-cost limits", () => {
  it("writes at most 500 rows in one statement", () => {
    expect(BOSS_CALL_BATCH).toBe(500);
  });

  it("lets a cost row wait 2 seconds in the buffer", () => {
    expect(BOSS_CALL_FLUSH_MS).toBe(2_000);
  });

  it("reuses a found funding source for 60 seconds before looking it up again", () => {
    expect(BOSS_CALL_SOURCE_TTL_MS).toBe(60_000);
  });
});

describe("bossCallCost", () => {
  it("takes the provider's own figure as a whole number of micro-dollars", () => {
    expect(bossCallCost(call({ providerMicros: 1_234.6 }))).toBe(1_235);
  });

  it("prefers the provider's figure over anything the tokens would price", () => {
    const priced = call({ providerMicros: 42, model: "gemini-embedding-001", kind: "embedding", tokens: { input: 1_000_000, output: 0 } });
    expect(bossCallCost(priced)).toBe(42);
  });

  it("keeps a provider figure of zero rather than treating it as absent", () => {
    expect(bossCallCost(call({ providerMicros: 0, tokens: { input: 1_000_000, output: 0 } }))).toBe(0);
  });

  it("clamps a negative provider figure to zero", () => {
    expect(bossCallCost(call({ providerMicros: -5 }))).toBe(0);
  });

  it("ignores a provider figure that is not a finite number and falls back to the tokens", () => {
    expect(bossCallCost(call({ providerMicros: Number.NaN, model: "gemini-embedding-001", kind: "embedding", tokens: { input: 1_000_000, output: 0 } }))).toBe(150_000);
    expect(bossCallCost(call({ providerMicros: Number.POSITIVE_INFINITY, model: "gemini-embedding-001", kind: "embedding", tokens: { input: 1_000_000, output: 0 } }))).toBe(150_000);
  });

  it("returns null with no provider figure and no tokens", () => {
    expect(bossCallCost(call())).toBeNull();
  });

  it("prices an embedding's input tokens at the model's published rate", () => {
    const embedding = (model: string, input: number) => bossCallCost(call({ model, kind: "embedding", tokens: { input, output: 0 } }));
    expect(embedding("google/gemini-embedding-001", 1_000_000)).toBe(150_000);
    expect(embedding("text-embedding-3-small", 1_000_000)).toBe(20_000);
    expect(embedding("text-embedding-3-large", 1_000_000)).toBe(130_000);
    expect(embedding("text-embedding-ada-002", 1_000_000)).toBe(100_000);
  });

  it("prices input tokens only, ignoring the output figure", () => {
    const withOutput = call({ model: "gemini-embedding-001", kind: "embedding", tokens: { input: 1_000_000, output: 9_000_000 } });
    expect(bossCallCost(withOutput)).toBe(150_000);
  });

  it("rounds the embedding figure to whole micro-dollars", () => {
    // 10 input tokens at $0.15 per million is 1.5 micro-dollars, rounded to 2.
    expect(bossCallCost(call({ model: "gemini-embedding-001", kind: "embedding", tokens: { input: 10, output: 0 } }))).toBe(2);
  });

  it("returns null for an embedding model with no published price, keeping only its tokens", () => {
    expect(bossCallCost(call({ model: "some-embedding-model", kind: "embedding", tokens: { input: 1_000_000, output: 0 } }))).toBeNull();
  });

  it("returns null for an embedding with no model named", () => {
    expect(bossCallCost(call({ kind: "embedding", tokens: { input: 1_000_000, output: 0 } }))).toBeNull();
  });

  it("returns null for a chat call with tokens but no provider figure, never guessing a price", () => {
    expect(bossCallCost(call({ model: "claude-sonnet-5-5", kind: "chat", tokens: { input: 1_000_000, output: 1_000_000 } }))).toBeNull();
    expect(bossCallCost(call({ model: "claude-sonnet-5-5", tokens: { input: 1_000_000, output: 1_000_000 } }))).toBeNull();
  });
});
