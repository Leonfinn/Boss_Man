import { describe, expect, it } from "vitest";
import { CONNECT_OPTIONS, FUNDING_PROVIDERS, accountLoginEnvs, connectAvailable, connectValueProblem, connectSetsUpElsewhere, connectSaves, fitsFundingSources, harnessForProvider, harnessProviderProblem, harnessProviders, harnessReadsAccount, harnessReadsLogin, modelForProvider, HARNESSES, harnessLoadsSkills, isClaudeModel, modelFitProblem, modelProvider, sourceServesModel } from "../src/funding.js";

describe("the connect step's list of ways to pay (BOS-2815)", () => {
  it("covers every provider an agent can run on, with a plan and a key by each other where both exist", () => {
    // Bedrock, Foundry and gateways are one "Other API provider" row.
    const covered = new Set(CONNECT_OPTIONS.filter((o) => o.id !== "other").map((o) => o.provider));
    expect([...FUNDING_PROVIDERS].filter((p) => !["bedrock", "foundry", "gateway"].includes(p)).every((p) => covered.has(p))).toBe(true);
    expect(CONNECT_OPTIONS.filter((o) => o.id === "other").map((o) => o.provider)).toEqual(["gateway"]);
    // Each provider's plan comes straight before its API key, so neither is set apart.
    const ids = CONNECT_OPTIONS.map((o) => o.id);
    expect(ids).toEqual(["claude-plan", "anthropic-key", "chatgpt-plan", "openai-key", "ollama-plan", "ollama-key", "synthetic", "openrouter", "google-plan", "other"]);
  });

  it("every plan that needs a command has steps with a link, and the ChatGPT plan with no value says how to sign in", () => {
    // A plan whose row needs a command on a computer has an install-first link (Rex's must-fix on BOS-2815).
    for (const o of CONNECT_OPTIONS.filter((x) => x.needs === "command" && x.command)) {
      expect(o.command!.installUrl, o.id).toMatch(/^https:\/\//);
      expect(o.command!.run, o.id).toBeTruthy();
    }
    // ChatGPT is signed in to in Codex: install first, with a link, then sign in.
    for (const id of ["chatgpt-plan"]) {
      const o = CONNECT_OPTIONS.find((x) => x.id === id)!;
      expect(o.signIn, id).not.toBeNull();
      expect(o.signIn!.installUrl, id).toMatch(/^https:\/\//);
      expect(o.signIn!.tool, id).toBeTruthy();
      // It saves no value here, so it is "set up elsewhere", not a box that would fail.
      expect(connectSaves(o), id).toBe(false);
      expect(connectSetsUpElsewhere(o), id).toBe(true);
    }
    // BOS-4796: the Ollama Cloud plan takes an API key in the browser with the same variable as the API key row.
    const ollamaPlan = CONNECT_OPTIONS.find((x) => x.id === "ollama-plan")!;
    const ollamaKey = CONNECT_OPTIONS.find((x) => x.id === "ollama-key")!;
    expect(ollamaPlan.needs).toBe("browser");
    expect(ollamaPlan.signIn).toBeNull();
    expect(ollamaPlan.command).toBeNull();
    expect(connectSaves(ollamaPlan)).toBe(true);
    expect(ollamaPlan.secret).toEqual(ollamaKey.secret);
    expect(ollamaPlan.secret!.envName).toBe("OLLAMA_API_KEY");
    expect(ollamaPlan.steps!.url).toMatch(/^https:\/\//);
    expect(ollamaPlan.billingNote).toBe("Your plan's included credit is used first. After that, Ollama uses any credit you have bought, which is real money.");
    expect(ollamaPlan.steps).toEqual(ollamaKey.steps);
    // Every option is either savable here, set up in its own tool, or (only "other") set in Settings → Secrets.
    for (const o of CONNECT_OPTIONS) expect(connectSaves(o) || connectSetsUpElsewhere(o) || o.id === "other", o.id).toBe(true);
  });

  it("names a model the account serves for every row, and marks the sign-ins that can't reach an agent yet", () => {
    // BOS-4794: each row's program, account and model is a valid set; null means the program's own default (Claude
    // on Anthropic, Codex on OpenAI, Antigravity on Google), so the starter team is never pinned to an older model.
    for (const o of CONNECT_OPTIONS) {
      expect(harnessProviders(o.harness), o.id).toContain(o.provider);
      if (o.model !== null) {
        expect(modelFitProblem(o.harness, o.provider, o.model), o.id).toBeNull();
        const owner = modelProvider(o.model);
        expect(owner === null || owner === o.provider, o.id).toBe(true);
      }
      if (["claude-plan", "anthropic-key", "openai-key", "chatgpt-plan", "google-plan"].includes(o.id)) expect(o.model, o.id).toBeNull();
    }
    // BOS-4886 / BOS-4796: both the ChatGPT plan and the Ollama Cloud plan are switched on, so no row is unavailable.
    expect(connectAvailable(CONNECT_OPTIONS.find((o) => o.id === "chatgpt-plan")!)).toBe(true);
    expect(connectAvailable(CONNECT_OPTIONS.find((o) => o.id === "ollama-plan")!)).toBe(true);
    expect(CONNECT_OPTIONS.filter((o) => !connectAvailable(o))).toEqual([]);
  });

  it("picks a fitting program and model outside the connect rows, keeping the current program only when it reads the account's login", () => {
    // BOS-4794: the "What pays for the CEO" picker sends this set with the account. An OpenRouter key moves a Claude
    // CEO to OpenCode, and a Claude plan (no kind, or subscription) moves an OpenCode CEO to Claude Code.
    expect(harnessForProvider("openrouter", "claude")).toBe("opencode");
    expect(harnessForProvider("openrouter", "claude", "api_payg")).toBe("opencode");
    expect(harnessForProvider("openrouter", "opencode", "api_payg")).toBe("opencode");
    expect(harnessForProvider("openai", "claude")).toBe("codex");
    expect(harnessForProvider("openai", "opencode", "api_payg")).toBe("opencode");
    expect(harnessForProvider("openai", "opencode", "subscription")).toBe("codex");
    expect(harnessForProvider("ollama", "claude")).toBe("opencode");
    expect(harnessForProvider("synthetic", "claude")).toBe("opencode");
    expect(harnessForProvider("google", "claude")).toBe("antigravity");
    expect(harnessForProvider("anthropic", "opencode")).toBe("claude");
    expect(harnessForProvider("anthropic", "opencode", "subscription")).toBe("claude");
    expect(harnessForProvider("anthropic", "opencode", "api_payg")).toBe("opencode");
    expect(harnessForProvider("anthropic", "claude", "subscription")).toBe("claude");
    expect(harnessForProvider("anthropic", "antigravity")).toBe("claude");
    expect(harnessForProvider("gateway", "opencode")).toBe("claude");
    expect(harnessForProvider("bedrock", "codex")).toBe("claude");
    expect(modelForProvider("ollama", "opencode", "claude-sonnet-4-5", "claude")).toBe("ollama-cloud/kimi-k3.1-pro");
    expect(modelForProvider("synthetic", "opencode", null, "claude")).toBe("synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017");
    expect(modelForProvider("openrouter", "opencode", "claude-sonnet-4-5", "claude")).toBe("openrouter/anthropic/claude-sonnet-4");
    expect(modelForProvider("google", "antigravity", "claude-sonnet-4-5", "claude")).toBeNull();
    expect(modelForProvider("anthropic", "claude", "gpt-5", "claude")).toBeNull();
    // The same rule the picker uses: which program reads the login this account gives.
    expect(harnessReadsAccount("openrouter", "api_payg", "opencode")).toBe(true);
    expect(harnessReadsAccount("openrouter", "api_payg", "claude")).toBe(false);
    expect(harnessReadsAccount("anthropic", "subscription", "claude")).toBe(true);
    expect(harnessReadsAccount("anthropic", "subscription", "opencode")).toBe(false);
    expect(harnessReadsAccount("anthropic", "api_payg", "opencode")).toBe(true);
    expect(harnessReadsAccount("anthropic", "api_payg", "claude")).toBe(true);
    expect(harnessReadsAccount("anthropic", "api_payg", "codex")).toBe(false);
    expect(harnessReadsAccount("openai", "api_payg", "opencode")).toBe(true);
    expect(harnessReadsAccount("openai", "subscription", "opencode")).toBe(false);
    expect(harnessReadsAccount("gateway", "api_payg", "claude")).toBe(true);
    expect(harnessReadsAccount("gateway", "api_payg", "opencode")).toBe(false);
    expect(harnessReadsAccount("google", "subscription", "antigravity")).toBe(true);
    expect(harnessReadsAccount("google", "subscription", "claude")).toBe(false);
    // BOS-4794 review: a Claude or ChatGPT plan can't be suggested on OpenCode, and the message doesn't point there.
    for (const [harness, provider, plan, owner] of [
      ["opencode", "anthropic", "Claude", "Claude Code"],
      ["opencode", "openai", "ChatGPT", "Codex"],
      ["claude", "openai", "ChatGPT", "Codex"],
      ["codex", "anthropic", "Claude", "Claude Code"],
    ] as const) {
      const problem = harnessProviderProblem(harness, provider, "subscription");
      expect(problem, `${harness} on ${provider} plan`).toContain(`${plan} plan`);
      expect(problem, `${harness} on ${provider} plan`).toContain(owner);
      expect(problem, `${harness} on ${provider} plan`).not.toContain("choose OpenCode");
    }
    expect(harnessProviderProblem("opencode", "anthropic", "api_payg")).toBeNull();
    expect(harnessProviderProblem("opencode", "openai", "api_payg")).toBeNull();
    expect(harnessProviderProblem("opencode", "synthetic", "subscription")).toBeNull();
    expect(harnessProviderProblem("opencode", "ollama", "subscription")).toBeNull();
    // The auto-pick skips a plan the program can't read instead of saving it.
    const planSource = [{ id: "p1", name: "Claude Max", kind: "subscription", provider: "anthropic" }];
    expect(fitsFundingSources("opencode", "", planSource)).toEqual([]);
    expect(fitsFundingSources("claude", "", planSource).map((s) => s.id)).toEqual(["p1"]);
  });

  it("BOS-4861: chooses the program from the login the account really has, so an OpenRouter gateway login keeps Claude Code", () => {
    const gateway = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"];
    expect(harnessReadsLogin("claude", gateway)).toBe(true);
    expect(harnessReadsLogin("opencode", gateway)).toBe(false);
    expect(harnessReadsAccount("openrouter", "api_payg", "claude", gateway)).toBe(true);
    expect(harnessReadsAccount("openrouter", "api_payg", "opencode", gateway)).toBe(false);
    expect(harnessForProvider("openrouter", "claude", "api_payg", gateway)).toBe("claude");
    // An OpenRouter API key is read only by OpenCode, so it still moves a Claude Code CEO to OpenCode.
    const apiKey = ["OPENROUTER_API_KEY"];
    expect(harnessReadsAccount("openrouter", "api_payg", "claude", apiKey)).toBe(false);
    expect(harnessReadsAccount("openrouter", "api_payg", "opencode", apiKey)).toBe(true);
    expect(harnessForProvider("openrouter", "claude", "api_payg", apiKey)).toBe("opencode");
    // No known login, or one no program reads: fall back to the provider and kind rule (BOS-4794).
    expect(harnessForProvider("openrouter", "claude", "api_payg")).toBe("opencode");
    expect(harnessForProvider("openrouter", "claude", "api_payg", [])).toBe("opencode");
    expect(harnessForProvider("openrouter", "claude", "api_payg", ["GIT_TOKEN"])).toBe("opencode");
    // A plan's sign-in stays with its own program, and Google's with Antigravity, whatever else is granted.
    expect(harnessReadsAccount("anthropic", "subscription", "opencode", ["ANTHROPIC_API_KEY"])).toBe(false);
    expect(harnessReadsAccount("anthropic", "subscription", "claude", ["CLAUDE_CODE_OAUTH_TOKEN"])).toBe(true);
    expect(harnessReadsAccount("google", "subscription", "claude", ["OPENCODE_CONFIG_CONTENT"])).toBe(false);
    expect(harnessReadsAccount("google", "subscription", "antigravity", [])).toBe(true);
  });

  it("BOS-4861: reads an account's real login env names from the company's grants", () => {
    const grants = [
      { secretId: "gateway", envName: "ANTHROPIC_BASE_URL" },
      { secretId: "gateway", envName: "ANTHROPIC_AUTH_TOKEN" },
      { secretId: "router", envName: "OPENROUTER_API_KEY" },
      { secretId: "deploy", envName: "ANTHROPIC_AUTH_TOKEN", deployTargetId: "t1" },
    ];
    expect(accountLoginEnvs({ secretId: "gateway", provider: "openrouter" }, grants).sort()).toEqual(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]);
    expect(accountLoginEnvs({ secretId: "router", provider: "openrouter" }, grants)).toEqual(["OPENROUTER_API_KEY"]);
    expect(accountLoginEnvs({ secretId: "other", provider: "openrouter" }, grants)).toEqual([]);
    // A keyless account uses the company's grants for its provider, and the gateway login Claude Code reads for OpenRouter.
    expect(accountLoginEnvs({ secretId: null, provider: "openrouter" }, grants).sort()).toEqual(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "OPENROUTER_API_KEY"]);
    expect(accountLoginEnvs({ secretId: null, provider: "ollama" }, [{ secretId: "cfg", envName: "OPENCODE_CONFIG_CONTENT" }])).toEqual(["OPENCODE_CONFIG_CONTENT"]);
    // A deploy-target grant is never a login for the company's runs.
    expect(accountLoginEnvs({ secretId: "deploy", provider: "openrouter" }, grants)).toEqual([]);
  });

  it("tells an owner what to do with a key that doesn't look like the provider's", () => {
    const claude = CONNECT_OPTIONS.find((o) => o.id === "claude-plan")!;
    const anthropic = CONNECT_OPTIONS.find((o) => o.id === "anthropic-key")!;
    expect(connectValueProblem(anthropic, "sk-ant-oat01-a-token")).toMatch(/That's a setup token, not an API key/);
    expect(connectValueProblem(anthropic, "sk-ant-api03-ok")).toBeNull();
    expect(connectValueProblem(anthropic, "nonsense")).toMatch(/isn't an Anthropic API key/);
    expect(connectValueProblem(claude, "sk-ant-api03-a-key")).toMatch(/That's an API key, not a setup token/);
    expect(connectValueProblem(claude, "sk-ant-oat01-ok")).toBeNull();
    expect(connectValueProblem(claude, "  sk-ant-oat01-with spaces ")).toBeNull();
    // A key Boss Man can't judge the shape of gets no made-up complaint.
    expect(connectValueProblem(CONNECT_OPTIONS.find((o) => o.id === "openrouter")!, "anything")).toBeNull();
    expect(connectValueProblem(claude, "")).toMatch(/empty/);
  });
});

describe("modelFitProblem (BOS-477)", () => {
  it("refuses a DeepSeek model on a Claude account, naming the field", () => {
    const problem = modelFitProblem("opencode", "anthropic", "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017");
    expect(problem).toContain("Anthropic");
    expect(problem).toContain("Claude models only");
    expect(problem).toContain("DeepSeek-V4.1-Flash-1017");
    expect(problem).toContain("provider");
  });

  it("allows Claude models and aliases on Anthropic, in any harness", () => {
    for (const model of ["claude-opus-4-5", "claude-sonnet", "opus", "default", "claude.3"]) {
      expect(modelFitProblem("claude", "anthropic", model)).toBeNull();
      expect(modelFitProblem("opencode", "anthropic", model)).toBeNull();
    }
  });

  it("accepts the provider-prefixed names OpenCode uses for the chosen provider", () => {
    expect(modelFitProblem("opencode", "anthropic", "anthropic/claude-sonnet-4-5")).toBeNull();
    expect(modelFitProblem("opencode", "openai", "openai/gpt-5")).toBeNull();
    // A prefix for a different provider is not this account's model.
    expect(modelFitProblem("opencode", "anthropic", "openai/gpt-5")).toContain("Claude models only");
    expect(modelFitProblem("opencode", "openai", "anthropic/claude-sonnet-4-5")).toContain("OpenAI models only");
  });

  it("lets the agent move to a provider that serves a non-Claude model", () => {
    // The same DeepSeek model is fine on its own provider; only Claude Code says to change provider.
    expect(modelFitProblem("opencode", "synthetic", "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBeNull();
    expect(modelFitProblem("claude", "anthropic", "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toContain("provider");
  });

  it("refuses the wrong model family on OpenAI, Ollama and Synthetic", () => {
    expect(modelFitProblem("codex", "openai", "claude-opus-4-5")).toContain("OpenAI models only");
    expect(modelFitProblem("codex", "openai", "gpt-5")).toBeNull();
    expect(modelFitProblem("opencode", "ollama", "synthetic/hf:deepseek-ai/DeepSeek")).toContain("Ollama");
    expect(modelFitProblem("opencode", "ollama", "qwen3:8b")).toBeNull();
    expect(modelFitProblem("opencode", "ollama", "ollama/qwen3:8b")).toBeNull();
    expect(modelFitProblem("opencode", "synthetic", "hf:deepseek-ai/DeepSeek")).toContain("synthetic/");
  });

  it("judges Ollama and Synthetic by the real names the catalog lists", () => {
    // From the second-opinion presets and the runner's OpenCode list.
    expect(modelFitProblem("opencode", "ollama", "gpt-oss-safeguard:20b")).toBeNull();
    expect(modelFitProblem("opencode", "ollama", "qwen3:8b")).toBeNull();
    expect(modelFitProblem("opencode", "synthetic", "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBeNull();
    // The same catalog names on the wrong provider.
    expect(modelFitProblem("opencode", "ollama", "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toContain("Ollama");
    expect(modelFitProblem("opencode", "synthetic", "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toContain("synthetic/");
  });

  it("leaves providers that serve a mix to their reported model list", () => {
    expect(modelFitProblem("opencode", "gateway", "anthropic/claude-sonnet-4")).toBeNull();
    expect(modelFitProblem("opencode", "bedrock", "anything")).toBeNull();
    expect(modelFitProblem("opencode", "anthropic", "")).toBeNull();
  });

  it("knows Claude model IDs", () => {
    expect(isClaudeModel("claude-opus-4-5")).toBe(true);
    expect(isClaudeModel("synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBe(false);
  });

  it("serves Ollama Cloud models (ollama-cloud/…) on the Ollama account (BOS-3526)", () => {
    // The live shapes: Freddy ran ollama-cloud/kimi-k3.1-pro on the Ollama account (BOS-3377), and the owner
    // picked Ollama Cloud/Mistral Large on the same account. Both are Ollama's, not OpenRouter's.
    for (const model of ["ollama-cloud/kimi-k3.1-pro", "ollama-cloud/mistral-large-4", "ollama-cloud/llama3.3-70b"]) {
      expect(modelFitProblem("opencode", "ollama", model)).toBeNull();
      expect(modelProvider(model)).toBe("ollama");
    }
    // Another provider's prefix is still not Ollama's, and an Ollama Cloud model is not Anthropic's.
    expect(modelFitProblem("opencode", "ollama", "openrouter/auto")).toContain("Ollama");
    expect(modelFitProblem("opencode", "anthropic", "ollama-cloud/mistral-large-4")).toContain("Claude models only");
    // A Claude or OpenAI model may be proxied by a gateway, so it isn't one provider's alone; only Ollama and
    // Synthetic are exclusive catalogues.
    expect(modelProvider("claude-opus-4-5")).toBeNull();
    expect(modelProvider("anthropic/claude-sonnet-4")).toBeNull();
    expect(modelProvider("synthetic/hf:x")).toBe("synthetic");
    expect(modelProvider("deepseek/deepseek-v4")).toBeNull();
  });

  it("claims a model by its prefix only, never a bare name, so OpenAI and Bedrock agents still fit (BOS-3526)", () => {
    // modelProvider says which account is the model's ALONE. A bare OpenAI or Bedrock id is claimed by its own
    // provider's list, not Ollama's, so it must not be attributed to Ollama (the review regression: gpt-5 on an
    // OpenAI account was refused as "Ollama's model").
    for (const model of ["gpt-5", "gpt-5-codex", "o3", "o4-mini", "codex-mini", "deepseek-chat", "us.anthropic.claude-sonnet-4"]) {
      expect(modelProvider(model)).toBeNull();
    }
    // A bare Ollama name is still served by an Ollama account (modelFitProblem's rule), it just isn't claimed.
    expect(modelFitProblem("opencode", "ollama", "qwen3:8b")).toBeNull();
    expect(modelProvider("qwen3:8b")).toBeNull();
    // The explicit Ollama prefixes are claimed.
    expect(modelProvider("ollama/qwen3:8b")).toBe("ollama");
    expect(modelProvider("ollama-cloud/mistral-large-4")).toBe("ollama");
    // A bare OpenAI model on an OpenAI account is accepted; on codex too.
    expect(modelFitProblem("codex", "openai", "gpt-5")).toBeNull();
    expect(modelFitProblem("codex", "openai", "o3")).toBeNull();
    expect(modelFitProblem("opencode", "bedrock", "us.anthropic.claude-sonnet-4")).toBeNull();
  });
});

describe("sourceServesModel (BOS-3609)", () => {
  it("a Claude subscription never serves a non-Claude model, so it is never booked to or switched onto", () => {
    const claudeMax = { provider: "anthropic" };
    expect(sourceServesModel("opencode", claudeMax, "ollama-cloud/kimi-k3.1-pro")).toBe(false);
    expect(sourceServesModel("opencode", claudeMax, "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBe(false);
    expect(sourceServesModel("opencode", claudeMax, "gpt-5")).toBe(false);
    // A Claude model is served, in any harness.
    expect(sourceServesModel("opencode", claudeMax, "claude-sonnet-4-5")).toBe(true);
    expect(sourceServesModel("claude", claudeMax, "opus")).toBe(true);
  });

  it("the Ollama account serves the kimi run the Claude card wrongly listed", () => {
    expect(sourceServesModel("opencode", { provider: "ollama" }, "ollama-cloud/kimi-k3.1-pro")).toBe(true);
  });

  it("is generic: it is the same rule modelFitProblem uses, for every provider", () => {
    for (const provider of FUNDING_PROVIDERS) {
      expect(sourceServesModel("opencode", { provider }, "claude-sonnet-4-5")).toBe(modelFitProblem("opencode", provider, "claude-sonnet-4-5") === null);
    }
  });
});

describe("harnessLoadsSkills (BOS-2354)", () => {
  it("says Claude Code and OpenCode load an agent's skills", () => {
    expect(harnessLoadsSkills("claude")).toBe(true);
    expect(harnessLoadsSkills("opencode")).toBe(true);
  });

  it("says Codex does not, since a skill given to a Codex agent does nothing", () => {
    expect(harnessLoadsSkills("codex")).toBe(false);
  });

  it("agrees with the harness list: every harness except Codex and Antigravity loads skills", () => {
    // Antigravity (BOS-3379) gets no skills: agy's plugin and skill folders are its own, and nothing is written into them.
    for (const { value } of HARNESSES) {
      expect(harnessLoadsSkills(value), value).toBe(value !== "codex" && value !== "antigravity");
    }
  });

  it("takes an exact harness name, so a misspelling or padding is not a skill harness", () => {
    for (const value of ["", " ", "Claude", "OPENCODE", "opencode ", " claude", "claude-code", "synthetic"]) {
      expect(harnessLoadsSkills(value), value).toBe(false);
    }
  });
});
