// BOS-4306: a Synthetic model that models.dev (so a stock OpenCode) hasn't listed yet is still offered and runs,
// because the runner adds Synthetic's own list to OpenCode's `synthetic` provider.
import { beforeEach, describe, expect, it } from "vitest";
import { opencodeEnv, syntheticModelsFor, syntheticProviderConfig } from "../src/session-manager.js";
import { forgetSyntheticModels, refreshSyntheticModels, syntheticModelConfig, syntheticModelsRead } from "../src/synthetic-models.js";

// Shaped like https://api.synthetic.new/openai/v1/models (read 16 Dec 2026), with the entries cut down to what matters.
const listing = {
  data: [
    { id: "infinite:small:vision", display_name: "Infinite", supported_features: ["tools"] },
    { id: "syn:large:text", display_name: "Large", supported_features: ["tools"] },
    {
      id: "hf:deepseek-ai/DeepSeek-V4.1-Flash-1214",
      display_name: "DeepSeek V4.1 Flash 12/14",
      context_length: 524288,
      max_output_length: 65536,
      supported_features: ["tools", "json_mode", "reasoning"],
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
    },
    { id: "hf:example/no-tools", display_name: "No tools", supported_features: ["json_mode"] },
    { id: "hf:example/bare", supported_features: ["tools"] },
  ],
};

const answer = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

beforeEach(() => forgetSyntheticModels());

describe("syntheticModelConfig", () => {
  it("keeps the hf: models that take tool calls, with their facts", () => {
    const models = syntheticModelConfig(listing);
    expect(Object.keys(models)).toEqual(["hf:deepseek-ai/DeepSeek-V4.1-Flash-1214", "hf:example/bare"]);
    expect(models["hf:deepseek-ai/DeepSeek-V4.1-Flash-1214"]).toEqual({
      name: "DeepSeek V4.1 Flash 12/14",
      tool_call: true,
      reasoning: true,
      limit: { context: 524288, output: 65536 },
      modalities: { input: ["text", "image"], output: ["text"] },
    });
    // No display name: the id is the name; no limits given: none are made up.
    expect(models["hf:example/bare"]).toEqual({ name: "hf:example/bare", tool_call: true, reasoning: false });
  });

  it("returns nothing for an answer of the wrong shape", () => {
    expect(syntheticModelConfig(null)).toEqual({});
    expect(syntheticModelConfig({ data: "nope" })).toEqual({});
    expect(syntheticModelConfig({ data: [null, { id: 5 }] })).toEqual({});
  });
});

describe("refreshSyntheticModels", () => {
  it("reads the list once an hour", async () => {
    let calls = 0;
    let now = 1_000_000;
    const fetchStub = (async () => (calls++, { ok: true, json: async () => listing })) as unknown as typeof fetch;
    await refreshSyntheticModels({ fetch: fetchStub, now: () => now });
    await refreshSyntheticModels({ fetch: fetchStub, now: () => now + 59 * 60_000 });
    expect(calls).toBe(1);
    await refreshSyntheticModels({ fetch: fetchStub, now: () => now + 61 * 60_000 });
    expect(calls).toBe(2);
    expect(Object.keys(syntheticModelsRead())).toContain("hf:deepseek-ai/DeepSeek-V4.1-Flash-1214");
  });

  it("keeps the last good list when Synthetic can't be reached, and waits 5 minutes before trying again", async () => {
    await refreshSyntheticModels({ fetch: answer(listing), now: () => 0 });
    let calls = 0;
    const down = (async () => {
      calls++;
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const later = 61 * 60_000;
    await refreshSyntheticModels({ fetch: down, now: () => later });
    await refreshSyntheticModels({ fetch: down, now: () => later + 60_000 });
    expect(calls).toBe(1);
    await refreshSyntheticModels({ fetch: down, now: () => later + 6 * 60_000 });
    expect(calls).toBe(2);
    expect(Object.keys(syntheticModelsRead()).length).toBe(2);
  });

  it("offers nothing, and does not throw, when the very first read fails or answers an error", async () => {
    await refreshSyntheticModels({ fetch: answer({}, false), now: () => 0 });
    expect(syntheticModelsRead()).toEqual({});
    forgetSyntheticModels();
    await refreshSyntheticModels({ fetch: (async () => { throw new Error("offline"); }) as unknown as typeof fetch, now: () => 0 });
    expect(syntheticModelsRead()).toEqual({});
  });
});

describe("OpenCode's config", () => {
  const models = syntheticModelConfig(listing);

  it("adds Synthetic's models to the synthetic provider only when it has some", () => {
    const config = JSON.parse(opencodeEnv(undefined, "ask", false, undefined, models).OPENCODE_CONFIG_CONTENT!);
    expect(config.provider.synthetic.models["hf:deepseek-ai/DeepSeek-V4.1-Flash-1214"].name).toBe("DeepSeek V4.1 Flash 12/14");
    expect(JSON.parse(opencodeEnv(undefined, "ask").OPENCODE_CONFIG_CONTENT!).provider).toBeUndefined();
  });

  it("keeps a provider and a model the owner already set up, and works beside Infinite mode", () => {
    const granted = JSON.stringify({ provider: { ollama: { options: { baseURL: "http://127.0.0.1:11434/v1" } }, synthetic: { options: { timeout: 5 }, models: { "hf:example/bare": { name: "Mine" } } } } });
    const config = JSON.parse(opencodeEnv(granted, "ask", true, undefined, models).OPENCODE_CONFIG_CONTENT!);
    expect(config.provider.ollama).toBeDefined();
    expect(config.provider.hf.models["infinite:small:vision"]).toBeDefined();
    expect(config.provider.synthetic.options).toEqual({ timeout: 5 });
    expect(config.provider.synthetic.models["hf:example/bare"]).toEqual({ name: "Mine" });
    expect(config.provider.synthetic.models["hf:deepseek-ai/DeepSeek-V4.1-Flash-1214"]).toBeDefined();
  });

  it("leaves the provider settings as they are with no list", () => {
    const existing = { ollama: {} };
    expect(syntheticProviderConfig(existing, {})).toBe(existing);
    expect(syntheticProviderConfig(undefined, {})).toBeUndefined();
  });

  it("puts the list in a run's config only for a run that holds a Synthetic key", async () => {
    await refreshSyntheticModels({ fetch: answer(listing), now: () => 0 });
    expect(Object.keys(syntheticModelsFor({ SYNTHETIC_API_KEY: "k" }))).toHaveLength(2);
    expect(syntheticModelsFor({ OPENROUTER_API_KEY: "k" })).toEqual({});
  });
});
