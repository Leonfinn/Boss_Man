// BOS-3335: the automatic "Paid from" pick. A model is served by some funding sources; one is set, several
// are ordered for the owner, and none is a plain refusal. The same rule runs in the forms and on the server.
import { describe, expect, it } from "vitest";
import { fitsFundingSources, fittingSubscriptionFor, fundingPickLine, movesToPayAsYouGo, type FundingFit } from "../src/funding.js";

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
    const gw = source("gw", { name: "OpenRouter", provider: "gateway", kind: "api_payg", models: ["deepseek/deepseek-v4"] });
    const other = source("gw2", { name: "LiteLLM", provider: "gateway", kind: "api_payg", models: ["openai/gpt-5"] });
    const fits = fitsFundingSources("opencode", "deepseek/deepseek-v4", [gw, other]);
    expect(fits.map((s) => s.id)).toEqual(["gw"]);
  });

  it("finds none, and says so plainly", () => {
    const sources = [source("claude-max", { name: "Claude Max", kind: "subscription" })];
    const fits = fitsFundingSources("opencode", "synthetic/model-x", sources);
    expect(fits).toEqual([]);
    expect(fundingPickLine(fits, null, null, "synthetic/model-x")).toContain("No funding source can pay for this model");
    expect(fundingPickLine(fits, null, null, "synthetic/model-x")).toContain("Settings → Funding");
  });

  it("picks the Ollama account for an Ollama Cloud model, never OpenRouter (BOS-3526)", () => {
    // The live shape of the bug: the owner picked Ollama Cloud/Mistral Large on OpenCode, the company has both
    // an Ollama plan (03690146) and OpenRouter (df49b71b), and neither has a readable model list. OpenRouter
    // had no rule ruling it out, so it won as "the only source"; only Ollama may pay for an ollama-cloud/… model.
    const ollama = source("03690146", { name: "Ollama Cloud", provider: "ollama", kind: "subscription", accountsForModels: true });
    const openrouter = source("df49b71b", { name: "OpenRouter", provider: "openrouter", kind: "api_payg" });
    const fits = fitsFundingSources("opencode", "ollama-cloud/mistral-large-4", [openrouter, ollama]);
    expect(fits.map((s) => s.id)).toEqual(["03690146"]);
    expect(fundingPickLine(fits, fits[0]!, null, "ollama-cloud/mistral-large-4")).toBe("Paid from: Ollama Cloud, the only source for this model.");
  });

  it("names no source when the only one could not serve the model (BOS-3526)", () => {
    // An OpenRouter API key whose reported list doesn't have the Ollama Cloud model can't pay for it either.
    const openrouter = source("df49b71b", { name: "OpenRouter", provider: "openrouter", kind: "api_payg", models: ["anthropic/claude-sonnet-4"] });
    const fits = fitsFundingSources("opencode", "ollama-cloud/mistral-large-4", [openrouter]);
    expect(fits).toEqual([]);
    expect(fundingPickLine(fits, null, null, "ollama-cloud/mistral-large-4")).toContain("No funding source can pay for this model");
  });

  it("still offers the OpenAI account for a bare OpenAI model (BOS-3526)", () => {
    // The review regression: gpt-5 was claimed for Ollama, so an OpenAI account was not offered for it at all.
    // An Ollama account can pull a bare name too, so it may also fit; the OpenAI plan must be among the fits.
    const openai = source("openai-plan", { name: "OpenAI", provider: "openai", kind: "subscription" });
    const ollama = source("ollama-plan", { name: "Ollama Cloud", provider: "ollama", kind: "subscription" });
    const fits = fitsFundingSources("codex", "gpt-5", [ollama, openai]);
    expect(fits.map((s) => s.id)).toContain("openai-plan");
    const openaiOnly = fitsFundingSources("codex", "gpt-5", [openai]);
    expect(openaiOnly.map((s) => s.id)).toEqual(["openai-plan"]);
    expect(fundingPickLine(openaiOnly, openaiOnly[0]!, null, "gpt-5")).toBe("Paid from: OpenAI, the only source for this model.");
    // A bare Ollama name on an Ollama account is still offered, and not on OpenAI.
    const ollamaFits = fitsFundingSources("opencode", "qwen3:8b", [openai, ollama]);
    expect(ollamaFits.map((s) => s.id)).toEqual(["ollama-plan"]);
  });

  it("fits a blank model to the account that can run the harness, so a Default hire is never unpaid (BOS-3586)", () => {
    // A Claude plan and an OpenAI plan are both connected; a Default (blank model) agent on Claude runs on the
    // Claude account, and the form says so instead of offering nothing.
    const claude = source("claude-max", { name: "Claude Max", kind: "subscription", provider: "anthropic" });
    const openai = source("openai-plan", { name: "OpenAI", provider: "openai", kind: "subscription" });
    const claudeFits = fitsFundingSources("claude", "", [claude, openai]);
    expect(claudeFits.map((s) => s.id)).toEqual(["claude-max"]);
    expect(fundingPickLine(claudeFits, claudeFits[0]!, null, "")).toBe("Paid from: Claude Max, the only source for this agent's default model.");
    // Codex on the default model fits the OpenAI plan.
    const codexFits = fitsFundingSources("codex", "", [claude, openai]);
    expect(codexFits.map((s) => s.id)).toEqual(["openai-plan"]);
  });

  it("offers every account that can run the harness for a blank model, current first (BOS-3586)", () => {
    const a = source("max-1", { name: "Claude Max", kind: "subscription", provider: "anthropic", fallbackRank: 1 });
    const b = source("max-2", { name: "Claude Max 2", kind: "subscription", provider: "anthropic", fallbackRank: 2 });
    const openai = source("openai-plan", { name: "OpenAI", provider: "openai", kind: "subscription" });
    expect(fitsFundingSources("claude", "", [openai, a, b]).map((s) => s.id)).toEqual(["max-1", "max-2"]);
    expect(fitsFundingSources("claude", "", [openai, a, b], "max-2").map((s) => s.id)).toEqual(["max-2", "max-1"]);
  });

  it("says no account can run the harness when none of the connected ones can, even for a blank model (BOS-3586)", () => {
    const openai = source("openai-plan", { name: "OpenAI", provider: "openai", kind: "subscription" });
    // No Claude-capable account, so a blank Claude Code agent has nothing that can run it.
    const fits = fitsFundingSources("claude", "", [openai]);
    expect(fits).toEqual([]);
    expect(fundingPickLine(fits, null, null, "")).toContain("No funding source can pay for this agent's default model");
  });

  it("auto-links a blank default model only for a harness with a fixed default, never OpenCode (BOS-3586 review)", () => {
    const claude = source("claude-max", { name: "Claude Max", kind: "subscription", provider: "anthropic" });
    const ollama = source("ollama-plan", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" });
    expect(fittingSubscriptionFor("opencode", [ollama, claude], "")).toBeNull();
    expect(fittingSubscriptionFor("claude", [ollama, claude], "")?.id).toBe("claude-max");
    // A named model still links to a plan that serves it, OpenCode included.
    expect(fittingSubscriptionFor("opencode", [claude, ollama], "ollama-cloud/mistral-large-4")?.id).toBe("ollama-plan");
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
