import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_OPTIONS } from "@boss-man/shared";
import type { Company } from "../src/api";

// BOS-3587: connecting a second account in the setup wizard never moves the CEO off the account it is paid from,
// and says so in plain words naming both. Live shape: a Claude plan is kind "subscription", an Ollama key "api".
const calls: Array<{ path: string; method: string; body?: unknown }> = [];
const state = {
  grants: [] as Array<{ secretId: string; envName: string; deployTargetId?: string | null }>,
  sources: [
    { id: "old", name: "App Co Claude plan", kind: "subscription", provider: "anthropic", secretId: "s1" },
    { id: "new", name: "App Co Ollama Cloud", kind: "api", provider: "ollama", secretId: "s2" },
    { id: "google", name: "App Co Google AI plan", kind: "subscription", provider: "google", secretId: null },
  ],
};
vi.mock("../src/api", () => ({
  api: async (path: string, opts?: { method?: string; body?: unknown }) => {
    calls.push({ path, method: opts?.method ?? "GET", ...(opts?.body !== undefined ? { body: opts.body } : {}) });
    if (path === "/api/funding-sources") return state.sources;
    if (path.endsWith("/grants")) return state.grants;
    if (path === "/api/secrets") return { secret: { id: "s2" } };
    return {};
  },
}));
const { runConnect, runPlan } = await import("../src/pages/SetupClaude");
const { theCeoAccountInUse } = await import("../src/pages/SetupClaude");

const ollama = CONNECT_OPTIONS.find((o) => o.provider === "ollama" && o.secret)!;
const company = (fundingSourceId: string | null): Company => ({ id: "c1", name: "App Co", mission: "m", paused: false, agents: [{ id: "a1", companyId: "c1", name: "CEO", role: "ceo", agentKind: "claude", model: null, fundingSourceId, paused: false, starred: false, duty: null }] });

describe("setup wizard, adding another account (BOS-3587)", () => {
  beforeEach(() => {
    calls.length = 0;
    state.grants = [];
    state.sources = [
      { id: "old", name: "App Co Claude plan", kind: "subscription", provider: "anthropic", secretId: "s1" },
      { id: "new", name: "App Co Ollama Cloud", kind: "api", provider: "ollama", secretId: "s2" },
      { id: "google", name: "App Co Google AI plan", kind: "subscription", provider: "google", secretId: null },
    ];
  });
  it("leaves the CEO on its old account and names both, with no code word", async () => {
    const msg = await runConnect(ollama as never, company("old"), "key", { sourceId: "new" }, {});
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(msg).toBe('App Co Ollama Cloud is saved, but your CEO still runs on App Co Claude plan. To use App Co Ollama Cloud instead, choose it on the "What pays for the CEO" step. App Co Ollama Cloud is pay as you go, so you are charged for each use. The key is stored encrypted and won\'t be shown again.');
    expect(msg).not.toContain("Saved.");
    expect(msg).not.toContain("confirm_payg");
  });
  it("points the CEO at the new account when it has none", async () => {
    const msg = await runConnect(ollama as never, company(null), "key", { sourceId: "new" }, {});
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
    expect(msg).toBe("Saved. Your CEO will run on App Co Ollama. The key is stored encrypted and won't be shown again, so there is nothing more to do here.");
  });

  it("saves a new secret with no end date, since the wizard has no expiry tickbox (BOS-4012)", async () => {
    const claude = CONNECT_OPTIONS.find((o) => o.secret?.kind === "claude_oauth_token")!;
    for (const option of [claude, ollama]) {
      calls.length = 0;
      await runConnect(option as never, company(null), "made-up-value", {}, {});
      const created = calls.find((c) => c.path === "/api/secrets" && c.method === "POST");
      expect(created, `${option.id} posts its secret`).toBeTruthy();
      expect(created!.body, `${option.id} sends no endsOn`).not.toHaveProperty("endsOn");
    }
  });
  it("leaves the CEO on its old account when a sign-in plan row is picked", async () => {
    const google = CONNECT_OPTIONS.find((o) => o.id === "google-plan")!;
    const msg = await runPlan(google, company("old"), { sourceId: "google" });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(msg).toBe("App Co Google AI plan is added, but you still need to sign in. Go to Settings → Funding and press Sign in to Google. Your CEO still runs on App Co Claude plan.");
  });
  it("re-picking the account the CEO already runs on keeps the program and model the owner chose (BOS-4794)", async () => {
    const onOllama: Company = {
      ...company("new"),
      agents: [{ ...company("new").agents[0]!, agentKind: "opencode", model: "ollama/qwen3:8b" }],
    };
    const msg = await runConnect(ollama as never, onOllama, "key", { sourceId: "new" }, {});
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(msg).toContain("Your CEO will run on");
    // A stored mismatch is repaired instead: the program and model are sent with the account.
    const wrongProgram = company("new");
    await runConnect(ollama as never, wrongProgram, "key", { sourceId: "new" }, {});
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.body).toEqual({ fundingSourceId: "new", agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro" });
  });
  it("BOS-4861: re-picking the CEO's OpenRouter account keeps Claude Code when its real login is the gateway login", async () => {
    state.grants = [
      { secretId: "s-gw", envName: "ANTHROPIC_BASE_URL" },
      { secretId: "s-gw", envName: "ANTHROPIC_AUTH_TOKEN" },
    ];
    state.sources = [{ id: "gw", name: "App Co OpenRouter", kind: "api_payg", provider: "openrouter", secretId: "s-gw" }];
    const openrouter = CONNECT_OPTIONS.find((o) => o.id === "openrouter")!;
    const onGateway: Company = {
      ...company("gw"),
      agents: [{ ...company("gw").agents[0]!, agentKind: "claude", model: "claude-opus-4-5" }],
    };
    const msg = await runConnect(openrouter as never, onGateway, "value", { secretId: "s-gw", granted: true, sourceId: "gw", replaced: true }, { "env:OPENROUTER_API_KEY": "s-gw" });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(msg).toContain("Your CEO will run on");
    // An API-key login on the same account moves the CEO to OpenCode.
    calls.length = 0;
    state.grants = [{ secretId: "s-gw", envName: "OPENROUTER_API_KEY" }];
    await runConnect(openrouter as never, onGateway, "value", { secretId: "s-gw", granted: true, sourceId: "gw", replaced: true }, { "env:OPENROUTER_API_KEY": "s-gw" });
    expect(calls.find((c) => c.method === "PATCH")?.body).toMatchObject({ fundingSourceId: "gw", agentKind: "opencode", model: "openrouter/anthropic/claude-sonnet-4" });
  });
  it("tells the owner where to sign in after a plan row pays for the CEO (BOS-4794)", async () => {
    const google = CONNECT_OPTIONS.find((o) => o.id === "google-plan")!;
    const msg = await runPlan(google, company(null), { sourceId: "new" });
    expect(msg).toContain("Settings → Funding");
    expect(msg).not.toContain("runner runs on");
  });
});

// BOS-3587, criterion 3: the "Connected" line names the CEO's real account, and stops naming it once the account or
// its key is removed. A key-less source is one whose secretId is no longer in the stored secrets.
describe("the Connected line names the CEO's real account (BOS-3587)", () => {
  const plan = { id: "claude", name: "App Co Claude plan", secretId: null };
  const apiKey = { id: "ollama", name: "App Co Ollama Cloud", secretId: "s2" };
  it("names the account the CEO is paid from while it is there", () => {
    expect(theCeoAccountInUse("claude", [plan, apiKey], new Set())).toBe("App Co Claude plan");
    expect(theCeoAccountInUse("ollama", [plan, apiKey], new Set(["s2"]))).toBe("App Co Ollama Cloud");
  });
  it("stops naming an account once its key is removed", () => {
    expect(theCeoAccountInUse("ollama", [plan, apiKey], new Set())).toBeNull();
  });
  it("stops naming an account once the account itself is removed", () => {
    expect(theCeoAccountInUse("gone", [plan], new Set())).toBeNull();
  });
  it("names nothing when the CEO has no account", () => {
    expect(theCeoAccountInUse(null, [plan, apiKey], new Set(["s2"]))).toBeNull();
  });
});
