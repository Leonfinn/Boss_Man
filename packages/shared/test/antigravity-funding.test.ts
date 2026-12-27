import { describe, expect, it } from "vitest";
import {
  antigravityModelGroup,
  CONNECT_OPTIONS,
  connectSaves,
  connectSetsUpElsewhere,
  FUNDING_PROVIDERS,
  fundingComboError,
  harnessProviderProblem,
  harnessProviders,
  HARNESSES,
} from "../src/funding.js";
import { RunnerCommand, RunnerEvent } from "../src/protocol.js";

// BOS-3379: a Google AI subscription runs only inside Google's own agy tool (Antigravity terms clause 6).

describe("Google subscription and the Antigravity harness", () => {
  it("offers google as a provider and antigravity as a harness", () => {
    expect(FUNDING_PROVIDERS).toContain("google");
    expect(HARNESSES.map((h) => h.value)).toContain("antigravity");
  });

  it("pairs google only with antigravity, both ways", () => {
    expect(harnessProviders("antigravity")).toEqual(["google"]);
    for (const h of ["claude", "codex", "opencode"]) {
      expect(harnessProviders(h)).not.toContain("google");
      expect(harnessProviderProblem(h, "google")).toMatch(/only through Google's own Antigravity tool/);
    }
    expect(harnessProviderProblem("antigravity", "anthropic")).toMatch(/runs only on a Google subscription/);
    expect(harnessProviderProblem("antigravity", "google")).toBeNull();
    expect(harnessProviderProblem("claude", "anthropic")).toBeNull();
  });

  it("allows a Google subscription and refuses any other Google kind", () => {
    expect(fundingComboError("subscription", "google")).toBeNull();
    expect(fundingComboError("api_payg", "google")).toMatch(/only be added as a subscription/);
  });

  it("puts Gemini and Claude/GPT models in their own group and returns null for unknown or unset models (fail safe)", () => {
    expect(antigravityModelGroup("gemini-4-neon")).toBe("gemini");
    expect(antigravityModelGroup("gemini-pro-orchestrator-argon")).toBe("gemini");
    expect(antigravityModelGroup("Gemini 3 Flash")).toBe("gemini");
    expect(antigravityModelGroup("claude-opus-5-5")).toBe("partner");
    expect(antigravityModelGroup("claude-sonnet-5-5")).toBe("partner");
    expect(antigravityModelGroup("gpt-oss-120b")).toBe("partner");
    expect(antigravityModelGroup("gpt-5")).toBe("partner");
    // Unknown or unset models have no known group so the scheduler holds them against every group's limits.
    expect(antigravityModelGroup("mistral-large")).toBeNull();
    expect(antigravityModelGroup("llama-4-scout")).toBeNull();
    expect(antigravityModelGroup("")).toBeNull();
    expect(antigravityModelGroup(null)).toBeNull();
    expect(antigravityModelGroup(undefined)).toBeNull();
  });

  it("lists a Google connect row that saves no secret and is signed in to on Settings → Funding", () => {
    const row = CONNECT_OPTIONS.find((o) => o.id === "google-plan")!;
    expect(row).toMatchObject({ provider: "google", kind: "subscription", harness: "antigravity", secret: null });
    expect(connectSaves(row)).toBe(false);
    expect(connectSetsUpElsewhere(row)).toBe(true);
    expect(row.signIn?.site).toMatch(/Settings → Funding/);
    expect(row.signIn?.checked).toBe("not yet confirmed");
  });
});

describe("Antigravity protocol messages", () => {
  it("accepts readings with known or future groups and refuses invalid group names or fractions over 1", () => {
    const ok = {
      type: "runner.antigravity",
      version: "1.5.23",
      signedIn: true,
      windows: [
        { group: "gemini", window: "weekly", remainingFraction: 0.9, resetsAt: null },
        { group: "partner", window: "five_hour", remainingFraction: 1, resetsAt: null },
        { group: "mistral_models", window: "weekly", remainingFraction: 0.75, resetsAt: "2026-12-15T11:36:49Z" },
      ],
      readAt: "2026-12-03T18:00:00Z",
    };
    expect(RunnerEvent.safeParse(ok).success).toBe(true);
    expect(RunnerEvent.safeParse({ ...ok, signedIn: "unknown", windows: [], error: "x" }).success).toBe(true);
    expect(RunnerEvent.safeParse({ ...ok, windows: [{ ...ok.windows[0], remainingFraction: 1.2 }] }).success).toBe(false);
    expect(RunnerEvent.safeParse({ ...ok, windows: [{ ...ok.windows[0], group: "Bad Group!" }] }).success).toBe(false);
  });

  it("carries the one-time code only on the sign-in code request", () => {
    expect(RunnerCommand.safeParse({ type: "antigravity.signin.code", requestId: "r", code: "4/abc" }).success).toBe(true);
    expect(RunnerCommand.safeParse({ type: "antigravity.signin.code", requestId: "r", code: "" }).success).toBe(false);
    expect(RunnerCommand.safeParse({ type: "models.probe", requestId: "r", agentKind: "antigravity" }).success).toBe(true);
  });
});
