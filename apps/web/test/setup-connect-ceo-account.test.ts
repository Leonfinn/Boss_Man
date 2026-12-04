import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_OPTIONS } from "@boss-man/shared";
import type { Company } from "../src/api";

// BOS-3587: connecting a second account in the setup wizard never moves the CEO off the account it is paid from,
// and says so in plain words naming both. Live shape: a Claude plan is kind "subscription", an Ollama key "api".
const calls: Array<{ path: string; method: string }> = [];
vi.mock("../src/api", () => ({
  api: async (path: string, opts?: { method?: string }) => {
    calls.push({ path, method: opts?.method ?? "GET" });
    if (path === "/api/funding-sources") return [{ id: "old", name: "App Co Claude plan", kind: "subscription", secretId: "s1" }, { id: "new", name: "App Co Ollama Cloud", kind: "api", secretId: "s2" }];
    if (path === "/api/secrets") return { secret: { id: "s2" } };
    return {};
  },
}));
const { runConnect } = await import("../src/pages/SetupClaude");

const ollama = CONNECT_OPTIONS.find((o) => o.provider === "ollama" && o.secret)!;
const company = (fundingSourceId: string | null): Company => ({ id: "c1", name: "App Co", mission: "m", paused: false, agents: [{ id: "a1", companyId: "c1", name: "CEO", role: "ceo", agentKind: "claude", model: null, fundingSourceId, paused: false, starred: false, duty: null }] });

describe("setup wizard, adding another account (BOS-3587)", () => {
  beforeEach(() => { calls.length = 0; });
  it("leaves the CEO on its old account and names both, with no code word", async () => {
    const msg = await runConnect(ollama as never, company("old"), "key", { sourceId: "new" }, {});
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(msg).toContain("App Co Ollama Cloud");
    expect(msg).toContain("still paid from App Co Claude plan");
    expect(msg).toContain("pay as you go");
    expect(msg).not.toContain("confirm_payg");
  });
  it("points the CEO at the new account when it has none", async () => {
    const msg = await runConnect(ollama as never, company(null), "key", { sourceId: "new" }, {});
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
    expect(msg).toContain("pays for the CEO");
  });
});
