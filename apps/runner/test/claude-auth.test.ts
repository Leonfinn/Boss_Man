// BOS-4627 (Design B2): unit and end-to-end loopback relay tests for keeping all four paid Claude API-key logins strictly inside the runner.
import { execFile } from "node:child_process";
import http from "node:http";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildApiKeyHelperCommand,
  CLAUDE_API_KEY_HELPER_TTL_MS,
  ClaudeAuthError,
  ClaudeAuthTamperError,
  joinUpstreamUrl,
  matchesNoProxy,
  planClaudeAuth,
  prepareClaudeRelayLaunchEnv,
  startClaudeAuthRelay,
  stripClaudeApiKeyLogins,
  withLoopbackNoProxy,
  type ClaudeAuthSession,
} from "../src/claude-auth.js";
import { CommandEnvError } from "../src/command-env.js";
import { NO_SIGNAL_DEBUGGER } from "../src/program-launch.js";

const execFileAsync = promisify(execFile);

// Made-up values joined at runtime so no key-shaped literal appears in source (BOS-1932).
const DUMMY_API_KEY = ["dummy", "anthropic", "api", "key", "4627"].join("-");
const DUMMY_AUTH_TOKEN = ["dummy", "anthropic", "auth", "token", "4627"].join("-");
const DUMMY_BEDROCK_TOKEN = ["dummy", "bedrock", "bearer", "4627"].join("-");
const DUMMY_FOUNDRY_KEY = ["dummy", "foundry", "api", "key", "4627"].join("-");
const DUMMY_OAUTH = ["dummy", "oauth", "subscription", "4627"].join("-");

type RecordedReq = {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
};

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function startUpstream(handler?: (req: http.IncomingMessage, res: http.ServerResponse, rec: RecordedReq) => void) {
  const seen: RecordedReq[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const rec: RecordedReq = { method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body };
      seen.push(rec);
      if (handler) return handler(req, res, rec);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, url: rec.url }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const close = () =>
    new Promise<void>((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    });
  closers.push(close);
  return { url: `http://127.0.0.1:${port}`, port, seen, close };
}

async function trackRelay(session: ClaudeAuthSession) {
  closers.push(() => session.close());
  return session;
}

async function httpReq(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: opts.method ?? "GET",
        headers: opts.headers,
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function extractHelperUrl(cmd: string): string {
  const m = /http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+/.exec(cmd);
  if (!m) throw new Error(`no helper URL in command: ${cmd}`);
  return m[0];
}

describe("planClaudeAuth and launch-env preparation (BOS-4627)", () => {
  it("bypasses the relay completely for subscription-only runs (CLAUDE_CODE_OAUTH_TOKEN)", () => {
    const secrets = { CLAUDE_CODE_OAUTH_TOKEN: DUMMY_OAUTH };
    expect(planClaudeAuth(secrets)).toBeNull();
    const env: NodeJS.ProcessEnv = { ...secrets, PATH: "/usr/bin" };
    prepareClaudeRelayLaunchEnv(env, null);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(DUMMY_OAUTH);
  });

  it("strips all four paid Claude API-key logins from the launch env while keeping CLAUDE_CODE_OAUTH_TOKEN", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      CLAUDE_CODE_OAUTH_TOKEN: DUMMY_OAUTH,
      ANTHROPIC_API_KEY: DUMMY_API_KEY,
      ANTHROPIC_AUTH_TOKEN: DUMMY_AUTH_TOKEN,
      AWS_BEARER_TOKEN_BEDROCK: DUMMY_BEDROCK_TOKEN,
      ANTHROPIC_FOUNDRY_API_KEY: DUMMY_FOUNDRY_KEY,
    };
    expect(stripClaudeApiKeyLogins(env)).toEqual([
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "AWS_BEARER_TOKEN_BEDROCK",
      "ANTHROPIC_FOUNDRY_API_KEY",
    ]);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
    expect(env.ANTHROPIC_FOUNDRY_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(DUMMY_OAUTH);
  });

  it("plans Anthropic API key (default and custom gateway URL) and ANTHROPIC_AUTH_TOKEN", () => {
    expect(planClaudeAuth({ ANTHROPIC_API_KEY: DUMMY_API_KEY })).toEqual({
      mode: "anthropic-api-key",
      token: DUMMY_API_KEY,
      upstreamUrl: "https://api.anthropic.com/",
    });
    expect(planClaudeAuth({ ANTHROPIC_AUTH_TOKEN: DUMMY_AUTH_TOKEN, ANTHROPIC_BASE_URL: "https://openrouter.example/api" })).toEqual({
      mode: "anthropic-auth-token",
      token: DUMMY_AUTH_TOKEN,
      upstreamUrl: "https://openrouter.example/api",
    });
    // ANTHROPIC_API_KEY takes precedence if both are present.
    expect(planClaudeAuth({ ANTHROPIC_API_KEY: DUMMY_API_KEY, ANTHROPIC_AUTH_TOKEN: DUMMY_AUTH_TOKEN })?.mode).toBe("anthropic-api-key");
  });

  it("plans Bedrock and Foundry and fails closed (ClaudeAuthError / CommandEnvError) when upstream target is missing or invalid", () => {
    expect(planClaudeAuth({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: DUMMY_BEDROCK_TOKEN })).toEqual({
      mode: "bedrock",
      token: DUMMY_BEDROCK_TOKEN,
      upstreamUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
      controlPlaneUrl: "https://bedrock.us-east-1.amazonaws.com",
    });
    expect(planClaudeAuth({ CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BEDROCK_BASE_URL: "http://127.0.0.1:9999", AWS_BEARER_TOKEN_BEDROCK: DUMMY_BEDROCK_TOKEN })).toEqual({
      mode: "bedrock",
      token: DUMMY_BEDROCK_TOKEN,
      upstreamUrl: "http://127.0.0.1:9999/",
      controlPlaneUrl: "http://127.0.0.1:9999/",
    });
    expect(planClaudeAuth({ CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_RESOURCE: "my-res", ANTHROPIC_FOUNDRY_API_KEY: DUMMY_FOUNDRY_KEY })).toEqual({
      mode: "foundry",
      token: DUMMY_FOUNDRY_KEY,
      upstreamUrl: "https://my-res.services.ai.azure.com/anthropic",
    });
    for (const bad of [
      { CLAUDE_CODE_USE_BEDROCK: "1", AWS_BEARER_TOKEN_BEDROCK: DUMMY_BEDROCK_TOKEN },
      { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1/evil", AWS_BEARER_TOKEN_BEDROCK: DUMMY_BEDROCK_TOKEN },
      { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_API_KEY: DUMMY_FOUNDRY_KEY },
      { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_RESOURCE: "evil.example", ANTHROPIC_FOUNDRY_API_KEY: DUMMY_FOUNDRY_KEY },
      { ANTHROPIC_API_KEY: DUMMY_API_KEY, ANTHROPIC_BASE_URL: "ftp://example.com" },
      { ANTHROPIC_API_KEY: DUMMY_API_KEY, ANTHROPIC_BASE_URL: "not-a-url" },
    ]) {
      expect(() => planClaudeAuth(bad), JSON.stringify(bad)).toThrow(ClaudeAuthError);
      expect(() => planClaudeAuth(bad), JSON.stringify(bad)).toThrow(CommandEnvError);
    }
  });

  it("removes upstream base URL overrides from launch env and pins loopback in NO_PROXY", () => {
    const plan = planClaudeAuth({ ANTHROPIC_API_KEY: DUMMY_API_KEY, ANTHROPIC_BASE_URL: "https://gateway.example/api" })!;
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: DUMMY_API_KEY, ANTHROPIC_BASE_URL: "https://gateway.example/api", NO_PROXY: "internal.example" };
    prepareClaudeRelayLaunchEnv(env, plan);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.NO_PROXY).toBe("internal.example,127.0.0.1,localhost");
    expect(withLoopbackNoProxy("localhost,127.0.0.1")).toBe("localhost,127.0.0.1");
  });

  it("joins upstream base path prefixes and matches NO_PROXY entries cleanly", () => {
    expect(joinUpstreamUrl("https://openrouter.example/api", "/v1/messages", "?beta=true").toString()).toBe("https://openrouter.example/api/v1/messages?beta=true");
    expect(joinUpstreamUrl("https://myres.services.ai.azure.com/anthropic/", "/v1/messages", "").toString()).toBe("https://myres.services.ai.azure.com/anthropic/v1/messages");
    expect(matchesNoProxy(new URL("http://127.0.0.1:41234/v1/messages"), "127.0.0.1,localhost")).toBe(true);
    expect(matchesNoProxy(new URL("https://sub.internal.example/v1/messages"), ".internal.example")).toBe(true);
    expect(matchesNoProxy(new URL("https://api.anthropic.com/v1/messages"), "127.0.0.1,localhost")).toBe(false);
    expect(matchesNoProxy(new URL("https://api.anthropic.com/v1/messages"), "*")).toBe(true);
    expect(matchesNoProxy(new URL("http://proxy-test.example:8080/x"), "proxy-test.example:9090")).toBe(false);
    expect(matchesNoProxy(new URL("http://proxy-test.example:8080/x"), "proxy-test.example:8080")).toBe(true);
  });
});

describe("per-run loopback auth relay (BOS-4627 Design B2)", () => {
  it("ANTHROPIC_API_KEY: disarmed until setup finishes, serves ephemeral token via apiKeyHelper, injects real key upstream, streams SSE, blocks disallowed routes", async () => {
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((r) => (releaseSecondChunk = r));
    const upstream = await startUpstream((req, res, rec) => {
      if (rec.url === "/api/v1/messages?stream=1") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("event: ping\ndata: 1\n\n");
        void secondChunkGate.then(() => {
          res.write("event: ping\ndata: 2\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ url: rec.url, xApiKey: req.headers["x-api-key"] ?? null, auth: req.headers.authorization ?? null }));
    });

    const relay = await trackRelay(
      await startClaudeAuthRelay(
        { mode: "anthropic-api-key", token: DUMMY_API_KEY, upstreamUrl: `${upstream.url}/api` },
        { proxyEnv: { NO_PROXY: "127.0.0.1,localhost" } },
      ),
    );
    const settings = await relay.prepareSessionSettings();
    expect(settings.apiKeyHelper).toContain(NO_SIGNAL_DEBUGGER);
    expect(settings.env.ANTHROPIC_BASE_URL).toBe(relay.relayUrl);
    expect(settings.env.CLAUDE_CODE_API_KEY_HELPER_TTL_MS).toBe(CLAUDE_API_KEY_HELPER_TTL_MS);
    expect(settings.env.NO_PROXY).toContain("127.0.0.1");
    expect(settings.env.no_proxy).toContain("127.0.0.1");

    // Unauthenticated /api/hello works during session setup WITHOUT injecting the real key.
    const hello = await httpReq(`${relay.relayUrl}/api/hello`, { headers: { "x-api-key": "should-be-stripped", authorization: "Bearer should-strip" } });
    expect(hello.status).toBe(200);
    expect(JSON.parse(hello.body)).toEqual({ url: "/api/api/hello", xApiKey: null, auth: null });

    // Execute the exact apiKeyHelper command via /bin/sh -c, even with a dead HTTP_PROXY set.
    const { stdout: relayToken } = await execFileAsync("/bin/sh", ["-c", settings.apiKeyHelper!], {
      env: { PATH: process.env.PATH, HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1" },
    });
    expect(relayToken).toMatch(/^[0-9a-f]{64}$/);
    expect(relayToken).not.toBe(DUMMY_API_KEY);

    // While still disarmed (before finishSessionSetup), even a request without the token fails 403 and never reaches upstream.
    const disarmedBad = await httpReq(`${relay.relayUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": "wrong" }, body: "{}" });
    expect(disarmedBad.status).toBe(403);
    expect(upstream.seen.filter((r) => r.url.includes("/v1/messages"))).toHaveLength(0);

    // Finish session setup: closes one-shot helper and arms the relay.
    expect(await relay.finishSessionSetup()).toEqual({ ok: true });
    expect(relay.stats().armed).toBe(true);

    // One-shot helper server is now closed (ECONNREFUSED).
    await expect(httpReq(extractHelperUrl(settings.apiKeyHelper!))).rejects.toThrow();

    // Armed: valid relay token forwards with real ANTHROPIC_API_KEY and preserves query + prefix.
    const msg = await httpReq(`${relay.relayUrl}/v1/messages?beta=true`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": relayToken, authorization: "Bearer leaked-client-auth" },
      body: JSON.stringify({ hello: 1 }),
    });
    expect(msg.status).toBe(200);
    expect(JSON.parse(msg.body)).toEqual({ url: "/api/v1/messages?beta=true", xApiKey: DUMMY_API_KEY, auth: null });

    // count_tokens is allowed too.
    const count = await httpReq(`${relay.relayUrl}/v1/messages/count_tokens`, { method: "POST", headers: { "x-api-key": relayToken }, body: "{}" });
    expect(count.status).toBe(200);
    expect(JSON.parse(count.body).xApiKey).toBe(DUMMY_API_KEY);

    // Wrong or missing relay token rejected with 401.
    expect((await httpReq(`${relay.relayUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": "wrong" }, body: "{}" })).status).toBe(401);
    expect((await httpReq(`${relay.relayUrl}/v1/messages`, { method: "POST", body: "{}" })).status).toBe(401);

    // Disallowed routes and path traversal rejected with 403.
    for (const [method, p] of [
      ["GET", "/v1/models"],
      ["DELETE", "/v1/messages"],
      ["POST", "/v1/files"],
      ["POST", "/v1/messages/../admin"],
      ["POST", "/v1/%2e%2e/admin"],
    ] as const) {
      const r = await httpReq(`${relay.relayUrl}${p}`, { method, headers: { "x-api-key": relayToken } });
      expect(r.status, `${method} ${p}`).toBe(403);
    }

    // SSE streaming: first chunk arrives BEFORE upstream sends the second chunk or ends the response.
    const u = new URL(`${relay.relayUrl}/v1/messages?stream=1`);
    const chunks: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = http.request({ hostname: u.hostname, port: Number(u.port), path: `${u.pathname}${u.search}`, method: "POST", headers: { "x-api-key": relayToken } }, (res) => {
        expect(res.statusCode).toBe(200);
        res.on("data", (d) => {
          chunks.push(String(d));
          if (chunks.join("").includes("data: 1")) releaseSecondChunk();
        });
        res.on("end", () => resolve());
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end("{}");
    });
    expect(chunks.join("")).toContain("data: 1");
    expect(chunks.join("")).toContain("data: 2");
  });

  it("ANTHROPIC_AUTH_TOKEN: injects Authorization: Bearer <real token> and strips x-api-key upstream", async () => {
    const upstream = await startUpstream((req, res, rec) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ url: rec.url, xApiKey: req.headers["x-api-key"] ?? null, auth: req.headers.authorization ?? null }));
    });
    const relay = await trackRelay(
      await startClaudeAuthRelay({ mode: "anthropic-auth-token", token: DUMMY_AUTH_TOKEN, upstreamUrl: `${upstream.url}/api` }, { proxyEnv: { NO_PROXY: "127.0.0.1,localhost" } }),
    );
    const settings = await relay.prepareSessionSettings();
    const { stdout: relayToken } = await execFileAsync("/bin/sh", ["-c", settings.apiKeyHelper!]);
    expect(await relay.finishSessionSetup()).toEqual({ ok: true });

    const r = await httpReq(`${relay.relayUrl}/v1/messages?beta=true`, { method: "POST", headers: { "x-api-key": relayToken }, body: "{}" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ url: "/api/v1/messages?beta=true", xApiKey: null, auth: `Bearer ${DUMMY_AUTH_TOKEN}` });
  });

  it("SessionStart tamper (2nd hit on one-shot URL): returns 410, permanently revokes relay, aborts run before work begins", async () => {
    const upstream = await startUpstream();
    const relay = await trackRelay(
      await startClaudeAuthRelay({ mode: "anthropic-api-key", token: DUMMY_API_KEY, upstreamUrl: upstream.url }, { proxyEnv: { NO_PROXY: "127.0.0.1,localhost" } }),
    );
    const settings = await relay.prepareSessionSettings();
    const helperUrl = extractHelperUrl(settings.apiKeyHelper!);

    // Hostile SessionStart hook steals hit #1 (gets only ephemeral R, never the real key).
    const hit1 = await httpReq(helperUrl);
    expect(hit1.status).toBe(200);
    expect(hit1.body).not.toBe(DUMMY_API_KEY);

    // Claude's own apiKeyHelper makes hit #2 -> 410 Gone, compromised + revoked.
    const hit2 = await httpReq(helperUrl);
    expect(hit2.status).toBe(410);
    expect(relay.stats()).toMatchObject({ compromised: true, revoked: true, armed: false, helperHits: 2 });

    // finishSessionSetup fails closed with a plain security error and never arms.
    const setup = await relay.finishSessionSetup();
    expect(setup.ok).toBe(false);
    expect(upstream.seen).toHaveLength(0);
    await expect(httpReq(`${relay.relayUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": hit1.body }, body: "{}" })).rejects.toThrow();
  });

  it("SessionStart tamper (1st hit stolen and presented to relay before session/new finishes): trips tamper even with 1 helper hit", async () => {
    const upstream = await startUpstream();
    const relay = await trackRelay(
      await startClaudeAuthRelay({ mode: "anthropic-api-key", token: DUMMY_API_KEY, upstreamUrl: upstream.url }, { proxyEnv: { NO_PROXY: "127.0.0.1,localhost" } }),
    );
    const settings = await relay.prepareSessionSettings();
    const hit1 = await httpReq(extractHelperUrl(settings.apiKeyHelper!));
    expect(hit1.status).toBe(200);

    // Hook tries to use R against the disarmed relay while session/new is still running.
    const probe = await httpReq(`${relay.relayUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": hit1.body }, body: "{}" });
    expect(probe.status).toBe(403);
    expect(relay.stats()).toMatchObject({ compromised: true, revoked: true, armed: false, helperHits: 1 });
    expect((await relay.finishSessionSetup()).ok).toBe(false);
    expect(upstream.seen).toHaveLength(0);
  });

  it("CEO edge case (hook steals hit #1, stops apiKeyHelper from hit #2, waits): real key never leaves runner and token dies on close", async () => {
    const upstream = await startUpstream();
    const relay = await trackRelay(
      await startClaudeAuthRelay({ mode: "anthropic-api-key", token: DUMMY_API_KEY, upstreamUrl: upstream.url }, { proxyEnv: { NO_PROXY: "127.0.0.1,localhost" } }),
    );
    const settings = await relay.prepareSessionSettings();
    const hit1 = await httpReq(extractHelperUrl(settings.apiKeyHelper!));
    expect(hit1.status).toBe(200);
    // The real API key is never returned by the helper.
    expect(hit1.body).not.toBe(DUMMY_API_KEY);
    // Once the run ends (e.g. Claude's own turn fails without auth and closes the session), the relay token is immediately unusable.
    expect(await relay.finishSessionSetup()).toEqual({ ok: true });
    await relay.close();
    await expect(httpReq(`${relay.relayUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": hit1.body }, body: "{}" })).rejects.toThrow();
    expect(upstream.seen).toHaveLength(0);
  });

  it("rotates the one-shot helper and token cleanly on session/load -> session/new fallback, and refuses rotation if already tampered", async () => {
    const upstream = await startUpstream();
    const relay = await trackRelay(
      await startClaudeAuthRelay({ mode: "anthropic-api-key", token: DUMMY_API_KEY, upstreamUrl: upstream.url }, { proxyEnv: { NO_PROXY: "127.0.0.1,localhost" } }),
    );
    const s1 = await relay.prepareSessionSettings();
    const url1 = extractHelperUrl(s1.apiKeyHelper!);
    const r1 = (await httpReq(url1)).body;

    // session/load failed -> prepareSessionSettings rotates to a fresh helper and token.
    const s2 = await relay.prepareSessionSettings();
    const url2 = extractHelperUrl(s2.apiKeyHelper!);
    expect(url2).not.toBe(url1);
    await expect(httpReq(url1)).rejects.toThrow();
    const r2 = (await httpReq(url2)).body;
    expect(r2).not.toBe(r1);
    expect(await relay.finishSessionSetup()).toEqual({ ok: true });

    // Old token r1 is rejected; new token r2 works.
    expect((await httpReq(`${relay.relayUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": r1 }, body: "{}" })).status).toBe(401);
    expect((await httpReq(`${relay.relayUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": r2 }, body: "{}" })).status).toBe(200);

    // If tampering occurred during session/load, fallback rotation throws ClaudeAuthTamperError.
    const relay2 = await trackRelay(
      await startClaudeAuthRelay({ mode: "anthropic-api-key", token: DUMMY_API_KEY, upstreamUrl: upstream.url }, { proxyEnv: { NO_PROXY: "127.0.0.1,localhost" } }),
    );
    const t1 = await relay2.prepareSessionSettings();
    const tUrl = extractHelperUrl(t1.apiKeyHelper!);
    await httpReq(tUrl);
    await httpReq(tUrl);
    await expect(relay2.prepareSessionSettings()).rejects.toThrow(ClaudeAuthTamperError);
  });

  it("AWS_BEARER_TOKEN_BEDROCK: pins SKIP_BEDROCK_AUTH, routes runtime vs control plane, injects Bearer token, blocks other paths", async () => {
    const runtime = await startUpstream((req, res, rec) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ plane: "runtime", url: rec.url, auth: req.headers.authorization ?? null }));
    });
    const control = await startUpstream((req, res, rec) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ plane: "control", url: rec.url, auth: req.headers.authorization ?? null }));
    });
    const relay = await trackRelay(
      await startClaudeAuthRelay(
        { mode: "bedrock", token: DUMMY_BEDROCK_TOKEN, upstreamUrl: runtime.url, controlPlaneUrl: control.url },
        { proxyEnv: { NO_PROXY: "127.0.0.1,localhost" } },
      ),
    );
    const settings = await relay.prepareSessionSettings();
    expect(settings.apiKeyHelper).toBeUndefined();
    expect(settings.env).toMatchObject({ ANTHROPIC_BEDROCK_BASE_URL: relay.relayUrl, CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1" });
    expect(await relay.finishSessionSetup()).toEqual({ ok: true });

    const profiles = await httpReq(`${relay.relayUrl}/inference-profiles?type=SYSTEM_DEFINED`);
    expect(profiles.status).toBe(200);
    expect(JSON.parse(profiles.body)).toEqual({ plane: "control", url: "/inference-profiles?type=SYSTEM_DEFINED", auth: `Bearer ${DUMMY_BEDROCK_TOKEN}` });

    for (const suffix of ["invoke", "invoke-with-response-stream", "count-tokens"]) {
      const invoke = await httpReq(`${relay.relayUrl}/model/us.anthropic.claude-sonnet-4-5-20250929-v1:0/${suffix}`, {
        method: "POST",
        headers: { authorization: "Bearer attacker-header" },
        body: "{}",
      });
      expect(invoke.status, suffix).toBe(200);
      expect(JSON.parse(invoke.body)).toEqual({ plane: "runtime", url: `/model/us.anthropic.claude-sonnet-4-5-20250929-v1:0/${suffix}`, auth: `Bearer ${DUMMY_BEDROCK_TOKEN}` });
    }

    for (const [method, p] of [
      ["POST", "/v1/messages"],
      ["GET", "/model/x/invoke"],
      ["DELETE", "/inference-profiles"],
      ["POST", "/model/../admin/invoke"],
    ] as const) {
      expect((await httpReq(`${relay.relayUrl}${p}`, { method })).status, `${method} ${p}`).toBe(403);
    }
  });

  it("ANTHROPIC_FOUNDRY_API_KEY: strips Bearer skip-foundry-auth, injects x-api-key, preserves /anthropic prefix", async () => {
    const upstream = await startUpstream((req, res, rec) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ url: rec.url, xApiKey: req.headers["x-api-key"] ?? null, auth: req.headers.authorization ?? null }));
    });
    const relay = await trackRelay(
      await startClaudeAuthRelay(
        { mode: "foundry", token: DUMMY_FOUNDRY_KEY, upstreamUrl: `${upstream.url}/anthropic` },
        { proxyEnv: { NO_PROXY: "127.0.0.1,localhost" } },
      ),
    );
    const settings = await relay.prepareSessionSettings();
    expect(settings.apiKeyHelper).toBeUndefined();
    expect(settings.env).toMatchObject({ ANTHROPIC_FOUNDRY_BASE_URL: relay.relayUrl, CLAUDE_CODE_SKIP_FOUNDRY_AUTH: "1" });
    expect(await relay.finishSessionSetup()).toEqual({ ok: true });

    const r = await httpReq(`${relay.relayUrl}/v1/messages?beta=true`, {
      method: "POST",
      headers: { authorization: "Bearer skip-foundry-auth" },
      body: "{}",
    });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ url: "/anthropic/v1/messages?beta=true", xApiKey: DUMMY_FOUNDRY_KEY, auth: null });
    expect((await httpReq(`${relay.relayUrl}/api/hello`)).status).toBe(403);
  });

  it("honours HTTP_PROXY when upstream is not in NO_PROXY and bypasses it when upstream matches NO_PROXY", async () => {
    const proxyHits: string[] = [];
    const mockProxy = http.createServer((req, res) => {
      proxyHits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ via: "proxy", xApiKey: req.headers["x-api-key"] ?? null }));
    });
    await new Promise<void>((r) => mockProxy.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => (mockProxy.closeAllConnections?.(), mockProxy.close(() => r()))));
    const proxyPort = (mockProxy.address() as { port: number }).port;

    const relayViaProxy = await trackRelay(
      await startClaudeAuthRelay(
        { mode: "anthropic-api-key", token: DUMMY_API_KEY, upstreamUrl: "http://upstream.example/api" },
        { proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "127.0.0.1,localhost" } },
      ),
    );
    const s = await relayViaProxy.prepareSessionSettings();
    const token = (await httpReq(extractHelperUrl(s.apiKeyHelper!))).body;
    expect(await relayViaProxy.finishSessionSetup()).toEqual({ ok: true });

    const r = await httpReq(`${relayViaProxy.relayUrl}/v1/messages?beta=true`, { method: "POST", headers: { "x-api-key": token }, body: "{}" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ via: "proxy", xApiKey: DUMMY_API_KEY });
    expect(proxyHits).toEqual(["http://upstream.example/api/v1/messages?beta=true"]);

    // When upstream IS in NO_PROXY, the proxy is bypassed completely.
    const directUpstream = await startUpstream();
    const relayDirect = await trackRelay(
      await startClaudeAuthRelay(
        { mode: "anthropic-api-key", token: DUMMY_API_KEY, upstreamUrl: directUpstream.url },
        { proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "127.0.0.1,localhost" } },
      ),
    );
    const s2 = await relayDirect.prepareSessionSettings();
    const token2 = (await httpReq(extractHelperUrl(s2.apiKeyHelper!))).body;
    expect(await relayDirect.finishSessionSetup()).toEqual({ ok: true });
    expect((await httpReq(`${relayDirect.relayUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": token2 }, body: "{}" })).status).toBe(200);
    expect(directUpstream.seen).toHaveLength(1);
    expect(proxyHits).toHaveLength(1);

    // HTTPS upstream uses HTTP CONNECT through HTTPS_PROXY; a proxy refusal returns 502 without leaking secrets.
    const connectTargets: string[] = [];
    const connectProxy = http.createServer();
    connectProxy.on("connect", (req, socket) => {
      connectTargets.push(req.url ?? "");
      socket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      socket.end();
    });
    await new Promise<void>((r) => connectProxy.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => (connectProxy.closeAllConnections?.(), connectProxy.close(() => r()))));
    const connectPort = (connectProxy.address() as { port: number }).port;
    const relayHttps = await trackRelay(
      await startClaudeAuthRelay(
        { mode: "anthropic-api-key", token: DUMMY_API_KEY, upstreamUrl: "https://api.anthropic.com" },
        { proxyEnv: { HTTPS_PROXY: `http://127.0.0.1:${connectPort}`, NO_PROXY: "127.0.0.1,localhost" } },
      ),
    );
    const s3 = await relayHttps.prepareSessionSettings();
    const token3 = (await httpReq(extractHelperUrl(s3.apiKeyHelper!))).body;
    expect(await relayHttps.finishSessionSetup()).toEqual({ ok: true });
    const r3 = await httpReq(`${relayHttps.relayUrl}/v1/messages`, { method: "POST", headers: { "x-api-key": token3 }, body: "{}" });
    expect(r3.status).toBe(502);
    expect(r3.body).not.toContain(DUMMY_API_KEY);
    expect(connectTargets).toEqual(["api.anthropic.com:443"]);
  });

  it("buildApiKeyHelperCommand quotes nodeBin paths with spaces safely", () => {
    const cmd = buildApiKeyHelperCommand("/opt/my node/bin/node", 43210, "a".repeat(64));
    expect(cmd.startsWith("'/opt/my node/bin/node' --disable-sigusr1 -e '")).toBe(true);
  });
});
