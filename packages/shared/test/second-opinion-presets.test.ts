import { describe, expect, it } from "vitest";
import { SECOND_OPINION_DEADLINE_MS, SECOND_OPINION_PRESETS } from "../src/second-opinion.js";

// Row 208 of the BOS-3516 helper sweep: the second-opinion deadline and the one-click preset list.
// The prompt, redaction and answer readers in the same file are covered elsewhere; these two were not.

describe("SECOND_OPINION_DEADLINE_MS", () => {
  it("gives the whole second opinion five seconds", () => {
    expect(SECOND_OPINION_DEADLINE_MS).toBe(5_000);
  });

  it("is a positive whole number of milliseconds", () => {
    expect(Number.isInteger(SECOND_OPINION_DEADLINE_MS)).toBe(true);
    expect(SECOND_OPINION_DEADLINE_MS).toBeGreaterThan(0);
  });
});

describe("SECOND_OPINION_PRESETS", () => {
  it("offers four fills in the order the Settings page shows them", () => {
    expect(SECOND_OPINION_PRESETS.map((p) => p.label)).toEqual([
      "gpt-oss-safeguard-20b on OpenRouter",
      "gpt-oss-safeguard-20b on your own Ollama",
      "DeepSeek V4.1 Flash on Synthetic",
      "Claude Haiku 5.5 on OpenRouter",
    ]);
  });

  it("gives every preset a label, a note, an OpenAI-compatible base URL and a model", () => {
    for (const preset of SECOND_OPINION_PRESETS) {
      expect(preset.label.trim()).not.toBe("");
      expect(preset.note.trim()).not.toBe("");
      expect(preset.baseUrl).toMatch(/^https?:\/\/.+/);
      expect(preset.baseUrl).toMatch(/\/v1$/);
      expect(preset.model.trim()).not.toBe("");
    }
  });

  it("marks exactly the two gpt-oss-safeguard presets as recommended", () => {
    expect(SECOND_OPINION_PRESETS.filter((p) => p.recommended).map((p) => p.label)).toEqual([
      "gpt-oss-safeguard-20b on OpenRouter",
      "gpt-oss-safeguard-20b on your own Ollama",
    ]);
    expect(SECOND_OPINION_PRESETS.filter((p) => !p.recommended).map((p) => p.label)).toEqual([
      "DeepSeek V4.1 Flash on Synthetic",
      "Claude Haiku 5.5 on OpenRouter",
    ]);
  });

  it("has a recommendation note on the first fill and no duplicate label or model", () => {
    expect(SECOND_OPINION_PRESETS[0]!.note.startsWith("Recommended:")).toBe(true);
    expect(new Set(SECOND_OPINION_PRESETS.map((p) => p.label)).size).toBe(SECOND_OPINION_PRESETS.length);
    expect(new Set(SECOND_OPINION_PRESETS.map((p) => p.model)).size).toBe(SECOND_OPINION_PRESETS.length);
  });

  it("keeps the local Ollama fill on the owner's own network, not inside the server container (BOS-4799)", () => {
    const local = SECOND_OPINION_PRESETS.find((p) => p.label.includes("Ollama"));
    expect(local?.baseUrl).toBe("http://192.168.1.50:11434/v1");
    expect(local?.baseUrl).not.toMatch(/localhost|127\.0\.0\.1|host\.docker\.internal/);
    expect(local?.model).toBe("gpt-oss-safeguard:20b");
    expect(local?.note).toContain("OLLAMA_HOST=0.0.0.0:11434");
    expect(local?.note).toContain("replace 192.168.1.50");
  });
});
