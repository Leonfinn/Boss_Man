// The setup-token check (R58): one tiny prompt in a session of its own, with tools refused.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { startCanaryModel } from "../src/canary.js";
import { checkClaude, claudeCheckFailure } from "../src/claude-check.js";
import { SessionManager } from "../src/session-manager.js";
import { claudeAdapterBin } from "./claude-adapter.js";

describe("setup-token check (R58)", () => {
  // Claude Code lives in the Claude pack now (DR-050, BOS-972): a real Claude session runs only where a pack is pointed at.
  it.skipIf(!claudeAdapterBin() || !process.env.CLAUDE_CODE_EXECUTABLE)("passes when Claude Code answers, refusing the tool call the stand-in asks for", async () => {
    const model = await startCanaryModel();
    try {
      const r = await checkClaude({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-stand-in", ANTHROPIC_BASE_URL: model.url, NO_PROXY: "127.0.0.1,localhost" }, { baseEnv: { PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE }, adapterBin: claudeAdapterBin()! });
      expect(r).toEqual({ ok: true, status: "passed", message: "Claude answered, so your token works." });
      expect(model.requests()).toBeGreaterThan(0);
    } finally {
      await model.close();
    }
  }, 150_000);

  it("fails without a token, and when Claude Code can't start", async () => {
    expect(await checkClaude({ ANTHROPIC_API_KEY: "sk-ant-api03-x" })).toMatchObject({ ok: false, status: "not_tested" });
    const r = await checkClaude({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" }, { baseEnv: { PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: "/nonexistent/claude" }, timeoutMs: 30_000 });
    expect(r).toMatchObject({ ok: false, status: "not_tested" });
  }, 60_000);

  it.skipIf(!claudeAdapterBin() || !process.env.CLAUDE_CODE_EXECUTABLE)("tells Claude's own 401/403 refusals from a proxy's 403 page (BOS-5087 security review)", async () => {
    const listen = (handler: http.RequestListener) =>
      new Promise<{ url: string; close: () => void }>((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } }));
      });
    const cases: Array<[string, number, string, string, string]> = [
      ["401 invalid", 401, "application/json", JSON.stringify({ type: "error", error: { type: "authentication_error", message: "Invalid bearer token" } }), "refused"],
      ["401 expired", 401, "application/json", JSON.stringify({ type: "error", error: { type: "authentication_error", message: "OAuth token has expired. Please obtain a new token." } }), "refused"],
      ["403 revoked", 403, "application/json", JSON.stringify({ type: "error", error: { type: "permission_error", message: "OAuth token has been revoked. Please obtain a new token." } }), "refused"],
      ["proxy 403 page", 403, "text/html", "<html>blocked</html>", "not_tested"],
    ];
    for (const [label, status, type, body, expected] of cases) {
      const server = await listen((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(status, { "content-type": type });
          res.end(body);
        });
      });
      try {
        const r = await checkClaude(
          { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-made-up", ANTHROPIC_BASE_URL: server.url, NO_PROXY: "127.0.0.1,localhost" },
          { baseEnv: { PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE }, adapterBin: claudeAdapterBin()! },
        );
        expect(r, label).toMatchObject({ ok: false, status: expected });
      } finally {
        server.close();
      }
    }
  }, 180_000);

  it("hands the check only the setup-token from the company's credentials", async () => {
    const replies: unknown[] = [];
    const given: Record<string, string>[] = [];
    const purposes: string[] = [];
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      emit: (_e: RunnerEvent) => {},
      resolveEnv: async () => ({}),
      resolveCompanyEnv: async (purpose) => (purposes.push(purpose), { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-t", ANTHROPIC_API_KEY: "sk-ant-api03-k", GIT_TOKEN: "g" }),
      checkClaude: async (creds) => (given.push(creds), { ok: true, message: "fine" }),
      reply: (requestId, result) => replies.push({ requestId, ...result }),
    });
    manager.handle({ type: "credential.check", requestId: "r1" });
    await new Promise((r) => setTimeout(r, 20));
    expect(purposes).toEqual(["check"]);
    expect(given).toEqual([{ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-t" }]);
    expect(replies).toEqual([{ requestId: "r1", ok: true, data: { ok: true, message: "fine" } }]);
    manager.shutdown();
  });
});

describe("setup-token check failure classes (BOS-5087)", () => {
  it("calls only Claude's own sign-in refusal refused", () => {
    expect(claudeCheckFailure("Invalid API key · Please run /login")).toMatchObject({ status: "refused", reason: "refused" });
    expect(claudeCheckFailure("OAuth token has expired")).toMatchObject({ status: "refused", reason: "refused" });
    expect(claudeCheckFailure("authentication_error: token revoked")).toMatchObject({ status: "refused", reason: "refused" });
    // Not about the token: output tokens, a proxy 403, or a generic fault must not tell the owner to replace it.
    expect(claudeCheckFailure("max output tokens exceeded")).toMatchObject({ status: "not_tested", reason: "other" });
    expect(claudeCheckFailure("403 Forbidden from proxy: request blocked")).toMatchObject({ status: "not_tested", reason: "other" });
    // Real Claude Code gives the same "Authentication required" for a refused token and a proxy 403 page, so the transcript's API status and message decide.
    expect(claudeCheckFailure("Authentication required", { status: 401, text: "Failed to authenticate. API Error: 401 Invalid bearer token" })).toMatchObject({ status: "refused", reason: "refused" });
    expect(claudeCheckFailure("Authentication required", { status: 403, text: "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator." })).toMatchObject({ status: "refused", reason: "refused" });
    expect(claudeCheckFailure("Authentication required", { status: 403, text: "Failed to authenticate. API Error: 403 Forbidden" })).toMatchObject({ status: "not_tested", reason: "other" });
  });

  it("tells a used-up allowance and missing Claude Code from a refusal", () => {
    expect(claudeCheckFailure("You've hit your usage limit")).toMatchObject({ status: "not_tested", reason: "allowance" });
    expect(claudeCheckFailure("Claude Code isn't installed on this runner yet, so the run didn't start. Details: no ready Claude pack yet.")).toMatchObject({ status: "not_tested", reason: "claude_missing" });
  });
});
