// BOS-3335: the automatic "Paid from" pick. A model is served by some funding sources; one is set, several
// are ordered for the owner, and none is a plain refusal. The same rule runs in the forms and on the server.
import { describe, expect, it } from "vitest";
import { fitsFundingSources, fundingPickLine, movesToPayAsYouGo, type FundingFit } from "../src/funding.js";

const source = (id: string, over: Partial<FundingFit> = {}): FundingFit => ({ id, name: id, kind: "api_payg", provider: "anthropic", ...over });

describe("fitsFundingSources (BOS-3335)", () => {
  it("finds the only source a model can run on", () => {
    const sources = [source("claude-max", { name: "Claude Max", kind: "subscription" }), source("synthetic", { name: "Synthetic", provider: "synthetic" })];
    const fits = fitsFundingSources("opencode", "synthetic/model-x", sources);
    expect(fits.map((s) => s.id)).toEqual(["synthetic"]);
    expect(fundingPickLine(fits, fits[0]!, null, "synthetic/model-x")).toBe("Paid from: Synthetic, the only source for this model.");
  });

  it("orders several Claude accounts by the owner's account switching order", () => {
    const sources = [source("b", { name: "Claude Max 2", kind: "subscription", fallbackRank: 2 }), source("a", { name: "Claude Max", kind: "subscription", fallbackRank: 1 })];
    const fits = fitsFundingSources("claude", "claude-opus-4-5", sources);
    expect(fits.map((s) => s.id)).toEqual(["a", "b"]);
    // Nothing stored yet: the first in account order is the pick.
    expect(fundingPickLine(fits, fits[0]!, null, "claude-opus-4-5")).toBe("Paid from: Claude Max.");
  });

  it("keeps the current source first when it still fits", () => {
    const sources = [source("a", { kind: "subscription", fallbackRank: 1 }), source("b", { kind: "subscription", fallbackRank: 2 })];
    const fits = fitsFundingSources("claude", "claude-opus-4-5", sources, "b");
    expect(fits.map((s) => s.id)).toEqual(["b", "a"]);
  });

  it("says what changed when the model re-picks the source", () => {
    const before = source("claude-max", { name: "Claude Max", kind: "subscription" });
    const now = source("synthetic", { name: "Synthetic", provider: "synthetic" });
    expect(fundingPickLine([now], now, before, "synthetic/model-x")).toBe("Paid from changed: Claude Max → Synthetic.");
  });

  it("judges a source by its reported model list when it has one (a gateway)", () => {
    const gw = source("gw", { name: "OpenRouter", provider: "gateway", kind: "api_payg", models: ["anthropic/claude-sonnet-5.5"] });
    const other = source("gw2", { name: "LiteLLM", provider: "gateway", kind: "api_payg", models: ["openai/gpt-5"] });
    const fits = fitsFundingSources("claude", "anthropic/claude-sonnet-5.5", [gw, other]);
    expect(fits.map((s) => s.id)).toEqual(["gw"]);
  });

  it("finds none, and says so plainly", () => {
    const sources = [source("claude-max", { name: "Claude Max", kind: "subscription" })];
    const fits = fitsFundingSources("opencode", "synthetic/model-x", sources);
    expect(fits).toEqual([]);
    expect(fundingPickLine(fits, null, null, "synthetic/model-x")).toContain("No funding source can pay for this model");
    expect(fundingPickLine(fits, null, null, "synthetic/model-x")).toContain("Settings → Funding");
  });
});

describe("movesToPayAsYouGo (BOS-3335)", () => {
  it("is true only from a subscription to a source that isn't one", () => {
    expect(movesToPayAsYouGo(source("fixed", { kind: "subscription" }), source("payg", { kind: "api_payg" }))).toBe(true);
    expect(movesToPayAsYouGo(source("fixed", { kind: "subscription" }), source("fixed2", { kind: "subscription" }))).toBe(false);
    expect(movesToPayAsYouGo(source("payg", { kind: "api_payg" }), source("fixed", { kind: "subscription" }))).toBe(false);
    expect(movesToPayAsYouGo(null, source("payg", { kind: "api_payg" }))).toBe(false);
  });
});
