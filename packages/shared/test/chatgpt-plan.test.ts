// BOS-4886: shared contract for ChatGPT plan Codex runs, connect row, runner capability and engagement/portal exclusions.
import { describe, expect, it } from "vitest";
import {
  CHATGPT_PLAN_AUTH_FEATURE,
  CHATGPT_PLAN_ENV_NAME,
  CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT,
  CHATGPT_PLAN_FORBIDDEN_PORTAL,
  CONNECT_OPTIONS,
  HARNESS_LOGINS,
  RUNNER_FEATURES,
  RunnerCommand,
  chatgptPlanForbidsWork,
  connectAvailable,
  connectSetsUpElsewhere,
  harnessForProvider,
  harnessReadsAccount,
} from "../src/index.js";

describe("ChatGPT plan shared contract (BOS-4886)", () => {
  it("enables the ChatGPT plan connect row with browser sign-in steps and Codex harness", () => {
    const row = CONNECT_OPTIONS.find((o) => o.id === "chatgpt-plan")!;
    expect(row).toBeDefined();
    expect(connectAvailable(row)).toBe(true);
    expect(row.notAvailable).toBeUndefined();
    expect(row.needs).toBe("browser");
    expect(row.kind).toBe("subscription");
    expect(row.provider).toBe("openai");
    expect(row.harness).toBe("codex");
    expect(row.model).toBeNull();
    expect(connectSetsUpElsewhere(row)).toBe(true);
    expect(row.signIn?.noInstall).toBe(true);
    expect(row.signIn?.needsFence).toBe(true);
    expect(row.signIn?.checked).toBeNull();
    expect(row.signIn?.site).toContain("Continue with ChatGPT");
    expect(harnessForProvider("openai", "claude", "subscription")).toBe("codex");
    expect(harnessReadsAccount("openai", "subscription", "codex")).toBe(true);
    expect(harnessReadsAccount("openai", "subscription", "opencode")).toBe(false);
  });

  it("registers the dedicated env var name and runner capability", () => {
    expect(CHATGPT_PLAN_ENV_NAME).toBe("CHATGPT_PLAN_ACCESS_TOKEN");
    expect(CHATGPT_PLAN_ENV_NAME).not.toBe("ACCESS_TOKEN");
    expect(HARNESS_LOGINS.codex).toContain(CHATGPT_PLAN_ENV_NAME);
    expect(RUNNER_FEATURES).toContain(CHATGPT_PLAN_AUTH_FEATURE);
  });

  it("accepts planAuth on run.start and rejects unknown values", () => {
    const base = {
      type: "run.start",
      runId: "11111111-1111-4111-8111-111111111111",
      agentId: "22222222-2222-4222-8222-222222222222",
      agentKind: "codex",
      model: null,
      fundingSourceId: "33333333-3333-4333-8333-333333333333",
      cwd: "/tmp/work",
      prompt: "Say hello",
      mcpToken: "bm_sess_test",
    } as const;
    expect(RunnerCommand.parse({ ...base, planAuth: "chatgpt" })).toMatchObject({ planAuth: "chatgpt" });
    expect(RunnerCommand.parse(base)).not.toHaveProperty("planAuth");
    expect(RunnerCommand.safeParse({ ...base, planAuth: "other" }).success).toBe(false);
  });

  it("forbids paying for engagement or portal work from the ChatGPT plan", () => {
    expect(chatgptPlanForbidsWork({ engagementId: "eng-1", isPortalFeedback: false })).toEqual({
      forbidden: true,
      kind: "engagement",
      reason: CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT,
    });
    expect(chatgptPlanForbidsWork({ engagementId: null, isPortalFeedback: true })).toEqual({
      forbidden: true,
      kind: "portal",
      reason: CHATGPT_PLAN_FORBIDDEN_PORTAL,
    });
    expect(chatgptPlanForbidsWork({ engagementId: "eng-1", isPortalFeedback: true })).toEqual({
      forbidden: true,
      kind: "engagement",
      reason: CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT,
    });
    expect(chatgptPlanForbidsWork({ engagementId: null, isPortalFeedback: false })).toEqual({ forbidden: false });
    expect(chatgptPlanForbidsWork({})).toEqual({ forbidden: false });
  });
});
