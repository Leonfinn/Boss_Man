// BOS-3006: harnessLabel and providerLabel turn a stored value into the name an owner reads.
import { describe, expect, it } from "vitest";
import { HARNESSES, PROVIDER_LABELS, harnessLabel, providerLabel } from "../src/funding.js";

describe("harnessLabel (BOS-3006)", () => {
  it("gives the name the Agents page shows for each harness", () => {
    expect(harnessLabel("claude")).toBe("Claude Code");
    expect(harnessLabel("codex")).toBe("Codex");
    expect(harnessLabel("opencode")).toBe("OpenCode");
  });

  it("gives every listed harness its own label", () => {
    for (const h of HARNESSES) expect(harnessLabel(h.value), h.value).toBe(h.label);
  });

  it("returns an unknown value unchanged", () => {
    expect(harnessLabel("gemini")).toBe("gemini");
    expect(harnessLabel("")).toBe("");
    expect(harnessLabel("Claude")).toBe("Claude");
  });
});

describe("providerLabel (BOS-3006)", () => {
  it("gives the label for each provider", () => {
    expect(providerLabel("bedrock")).toBe("Amazon Bedrock");
    expect(providerLabel("foundry")).toBe("Microsoft Foundry");
    expect(providerLabel("anthropic")).toBe("Anthropic");
    expect(providerLabel("openai")).toBe("OpenAI");
    expect(providerLabel("gateway")).toBe("LLM gateway");
    expect(providerLabel("openrouter")).toBe("OpenRouter");
    expect(providerLabel("ollama")).toBe("Ollama");
    expect(providerLabel("synthetic")).toBe("Synthetic");
  });

  it("gives every provider in PROVIDER_LABELS its label", () => {
    for (const [value, label] of Object.entries(PROVIDER_LABELS)) expect(providerLabel(value), value).toBe(label);
  });

  it("returns an unknown value unchanged", () => {
    expect(providerLabel("google")).toBe("google");
    expect(providerLabel("")).toBe("");
    expect(providerLabel("Bedrock")).toBe("Bedrock");
  });
});
