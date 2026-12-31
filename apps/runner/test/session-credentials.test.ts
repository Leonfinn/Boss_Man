// BOS-322: the git credential stays with the daemon; an agent's session never holds it.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SessionManager, withoutGitCredentials } from "../src/session-manager.js";
import { gitAuthEnv, safeGitEnv } from "../src/workspace.js";

const start = { type: "run.start", runId: randomUUID(), agentId: randomUUID(), agentKind: "claude", model: null, fundingSourceId: randomUUID(), cwd: "/tmp", prompt: "x", mcpToken: "bm_x" } as const;

function launchEnv(secrets: Record<string, string>, baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" }) {
  const m = new SessionManager({ mcpUrl: "http://127.0.0.1:1/mcp", baseEnv, resolveEnv: async () => ({}), emit: () => {} });
  return (m as unknown as { launchEnv: (c: typeof start, s: Record<string, string>) => NodeJS.ProcessEnv }).launchEnv(start, secrets);
}

describe("an agent session's environment", () => {
  const secrets = { GIT_TOKEN: "ghp_secret_token", GIT_USERNAME: "bot", PENPOT_TOKEN: "pp-1" };

  it("carries no git credential, in any form git reads it", () => {
    const env = launchEnv(secrets);
    const blob = JSON.stringify(env);
    expect(env.GIT_TOKEN).toBeUndefined();
    expect(env.GIT_USERNAME).toBeUndefined();
    // BOS-4417 adds git hardening entries (core.hooksPath, core.fsmonitor, credential.helper, commit.gpgSign), never auth headers.
    const configKeys = Object.entries(env).filter(([k]) => k.startsWith("GIT_CONFIG_KEY_")).map(([, v]) => v);
    expect(configKeys).not.toContain("http.extraHeader");
    expect(configKeys).toContain("core.hooksPath");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(blob).not.toContain("ghp_secret_token");
    expect(blob).not.toContain(Buffer.from("bot:ghp_secret_token").toString("base64"));
  });

  it("still carries the other granted secrets, and a push fails instead of prompting", () => {
    const env = launchEnv(secrets);
    expect(env.PENPOT_TOKEN).toBe("pp-1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("is marked as an agent session for every harness, even when a secret tries to clear it (BOS-662)", () => {
    for (const agentKind of ["claude", "codex", "opencode"] as const) {
      const m = new SessionManager({ mcpUrl: "http://127.0.0.1:1/mcp", baseEnv: { PATH: "/usr/bin" }, resolveEnv: async () => ({}), emit: () => {} });
      const env = (m as unknown as { launchEnv: (c: unknown, s: Record<string, string>) => NodeJS.ProcessEnv }).launchEnv({ ...start, agentKind }, { BOSSMAN_AGENT_SESSION: "" });
      expect(env.BOSSMAN_AGENT_SESSION).toBe("1");
    }
  });

  it("commits as the agent running, whatever user.name the shared repo config holds (BOS-255)", () => {
    const m = new SessionManager({ mcpUrl: "http://127.0.0.1:1/mcp", baseEnv: { PATH: "/usr/bin", GIT_AUTHOR_NAME: "Senior Developer" }, resolveEnv: async () => ({}), emit: () => {} });
    const env = (m as unknown as { launchEnv: (c: unknown, s: Record<string, string>) => NodeJS.ProcessEnv }).launchEnv({ ...start, agentName: "George - DeepSeek Developer" }, { GIT_AUTHOR_NAME: "Other", GIT_COMMITTER_NAME: "Other" });
    expect(env.GIT_AUTHOR_NAME).toBe("George - DeepSeek Developer");
    expect(env.GIT_COMMITTER_NAME).toBe("George - DeepSeek Developer");
    expect(env.GIT_AUTHOR_EMAIL).toBe("bossman@localhost");
    expect(env.GIT_COMMITTER_EMAIL).toBe("bossman@localhost");
  });

  it("does not take the runner's own token from the environment it was started with", () => {
    const env = launchEnv({}, { PATH: "/usr/bin", BOSSMAN_RUNNER_TOKEN: "runner-secret", BOSSMAN_RUNNER_TOKEN_FILE: "/run/secrets/runner_token" });
    expect(JSON.stringify(env)).not.toContain("runner-secret");
    expect(env.BOSSMAN_RUNNER_TOKEN_FILE).toBeUndefined();
  });

  it("strips pre-built git auth names if a secret is named like one", () => {
    const out = withoutGitCredentials({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: "Authorization: x", GIT_ASKPASS: "/x", KEEP: "1" });
    expect(out).toEqual({ KEEP: "1" });
  });

  it("withholds a push or package token granted under a forge's own name (BOS-396)", () => {
    // Each of these is a credential git or a package tool pushes with; a granted secret by that name used to reach the session.
    const named = {
      GITLAB_TOKEN: "glpat-1",
      GL_TOKEN: "glpat-2",
      CI_JOB_TOKEN: "ci-3",
      BITBUCKET_TOKEN: "bb-4",
      ATLASSIAN_API_TOKEN: "atl-5",
      NPM_TOKEN: "npm-6",
      NODE_AUTH_TOKEN: "npm-7",
      YARN_NPM_AUTH_TOKEN: "npm-8",
      VERCEL_TOKEN: "vc-9",
      GITHUB_PAT: "ghp-10",
      GH_PAT: "ghp-11",
      // The prefixed forms: a suffix would say which repo or registry, so the whole family is withheld.
      GITHUB_TOKEN_WORK: "ghp-12",
      GITLAB_TOKEN_WORK: "glpat-13",
      NPM_TOKEN_LEGACY: "npm-14",
      KEEP: "kept",
    };
    const out = withoutGitCredentials(named);
    expect(out).toEqual({ KEEP: "kept" });
  });

  it("withholds those names from an agent session's environment too (BOS-396)", () => {
    const env = launchEnv({ GITLAB_TOKEN: "glpat-session", NPM_TOKEN: "npm-session", BITBUCKET_TOKEN: "bb-session", GL_TOKEN: "gl-session", PENPOT_TOKEN: "pp-2" });
    expect(JSON.stringify(env)).not.toContain("glpat-session");
    expect(JSON.stringify(env)).not.toContain("npm-session");
    expect(JSON.stringify(env)).not.toContain("bb-session");
    expect(JSON.stringify(env)).not.toContain("gl-session");
    expect(env.PENPOT_TOKEN).toBe("pp-2");
  });

  it("keeps credentials that only look like a token name, so an ordinary secret still arrives (BOS-396)", () => {
    const env = launchEnv({ TOKEN_LIMIT: "100", MY_TOKEN: "mine", NPM_REGISTRY: "https://registry.example", GIT_AUTHOR_NAME: "Kit" });
    expect(Object.keys(env).filter((k) => ["TOKEN_LIMIT", "MY_TOKEN", "NPM_REGISTRY", "GIT_AUTHOR_NAME"].includes(k))).toHaveLength(4);
  });

  it("leaves the daemon's own git authentication intact", () => {
    expect(gitAuthEnv(secrets).GIT_CONFIG_VALUE_0).toContain(Buffer.from("bot:ghp_secret_token").toString("base64"));
  });

  it("gives the daemon the auth header and the session none, from the same granted secrets", () => {
    const daemon = safeGitEnv(gitAuthEnv(secrets));
    const headers = Object.values(daemon).filter((v) => v.startsWith("Authorization: Basic "));
    expect(headers).toHaveLength(1);
    expect(headers[0]).toContain(Buffer.from("bot:ghp_secret_token").toString("base64"));
    expect(JSON.stringify(launchEnv(secrets))).not.toContain("Authorization: Basic");
  });

  it("withholds all four paid Claude API-key logins from Claude's launch env while keeping CLAUDE_CODE_OAUTH_TOKEN (BOS-4627)", () => {
    const apiEnv = launchEnv({
      ANTHROPIC_API_KEY: "dummy-api-key",
      ANTHROPIC_AUTH_TOKEN: "dummy-auth-token",
      AWS_BEARER_TOKEN_BEDROCK: "dummy-bedrock-token",
      ANTHROPIC_FOUNDRY_API_KEY: "dummy-foundry-key",
      ANTHROPIC_BASE_URL: "https://gateway.example/api",
    });
    expect(apiEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(apiEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(apiEnv.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
    expect(apiEnv.ANTHROPIC_FOUNDRY_API_KEY).toBeUndefined();
    expect(apiEnv.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(apiEnv.NO_PROXY).toContain("127.0.0.1");

    const oauthEnv = launchEnv({ CLAUDE_CODE_OAUTH_TOKEN: "dummy-oauth-token" });
    expect(oauthEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe("dummy-oauth-token");

    // Host baseEnv credentials never hijack a subscription run or strip its custom ANTHROPIC_BASE_URL (Rod round 1).
    const hostIsolated = launchEnv(
      { CLAUDE_CODE_OAUTH_TOKEN: "dummy-oauth-token", ANTHROPIC_BASE_URL: "https://oauth-proxy.example" },
      { PATH: "/usr/bin", ANTHROPIC_API_KEY: "host-leaked-key", ANTHROPIC_BASE_URL: "https://host.example" },
    );
    expect(hostIsolated.CLAUDE_CODE_OAUTH_TOKEN).toBe("dummy-oauth-token");
    expect(hostIsolated.ANTHROPIC_API_KEY).toBeUndefined();
    expect(hostIsolated.ANTHROPIC_BASE_URL).toBe("https://oauth-proxy.example");
  });

  it("sets CLAUDE_CODE_MAX_OUTPUT_TOKENS=128000 only for Claude runs with an explicit model ID, keeping any granted override (BOS-4668)", () => {
    const launchFor = (cmdPatch: Record<string, unknown>, secretOverrides: Record<string, string> = {}, baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" }) => {
      const m = new SessionManager({ mcpUrl: "http://127.0.0.1:1/mcp", baseEnv, resolveEnv: async () => ({}), emit: () => {} });
      return (m as unknown as { launchEnv: (c: unknown, s: Record<string, string>) => NodeJS.ProcessEnv }).launchEnv({ ...start, ...cmdPatch }, secretOverrides);
    };

    // Explicit Claude model IDs get the 128000 cap alongside ANTHROPIC_DEFAULT_OPUS_MODEL.
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"]) {
      const env = launchFor({ agentKind: "claude", model });
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(model);
      expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("128000");
    }

    // A granted value wins over the default; a host baseEnv value does not leak in (not in BASE_ENV_KEYS).
    expect(launchFor({ agentKind: "claude", model: "claude-opus-5-6" }, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64000" }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("64000");
    expect(launchFor({ agentKind: "claude", model: "claude-opus-5-6" }, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "  " }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("128000");
    expect(launchFor({ agentKind: "claude", model: "claude-opus-5-6" }, {}, { PATH: "/usr/bin", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000" }).CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("128000");

    // Claude alias runs and unset-model runs do not get the setting.
    for (const model of [null, "default", "opus", "sonnet", "haiku", "fable"]) {
      const env = launchFor({ agentKind: "claude", model });
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
      expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    }

    // Other harnesses (Codex, OpenCode, Antigravity) do not get the setting, even with an explicit model ID.
    for (const [agentKind, model] of [
      ["codex", "gpt-5.2"],
      ["opencode", "anthropic/claude-opus-5-6"],
      ["antigravity", "gemini-4-neon"],
    ] as const) {
      const env = launchFor({ agentKind, model });
      expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    }
  });
});
