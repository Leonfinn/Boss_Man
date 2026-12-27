// BOS-4627 (Design B2): keep all four paid Claude API-key logins strictly inside the runner process.
//
// Why: Claude Code 2.1.316 passes API-key env vars to commands, shell snapshots, env probes, hooks (including separate-`args`
// hooks and command-line hooks' parent `/bin/sh`), local tool servers, and git; and a project's `SessionStart` hook runs ~70 ms
// before `apiKeyHelper` and can read `--settings` from `/proc/<claude_pid>/cmdline`. Keeping every real key strictly inside the
// runner process closes both leaks at the source:
//   - All 4 paid Claude login names are withheld from Claude's start-up environment (`stripClaudeApiKeyLogins`).
//   - A per-run `127.0.0.1:0` loopback auth relay forwards only the narrow model-API routes upstream and injects the real key
//     in the runner process itself.
//   - For `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`, Claude authenticates to the relay with a random 32-byte per-run
//     ephemeral relay token `R` fetched from a one-shot `127.0.0.1:0` helper endpoint during `session/new` (or `session/load`).
//     The relay starts DISARMED (returning 403 to authenticated inference routes) until `session/new` finishes. Any second hit on
//     the one-shot endpoint, or any attempt to use `R` while disarmed, marks the relay compromised, permanently revokes it, and
//     aborts the run before any work begins. The one-shot helper closes unconditionally right after `session/new`.
//   - For `AWS_BEARER_TOKEN_BEDROCK` and `ANTHROPIC_FOUNDRY_API_KEY`, Claude uses `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1` /
//     `CLAUDE_CODE_SKIP_FOUNDRY_AUTH=1` with `ANTHROPIC_BEDROCK_BASE_URL` / `ANTHROPIC_FOUNDRY_BASE_URL` pinned in run-level
//     `settings.env`, which overrides any project `.claude/settings.json`.
//   - Subscription runs (`CLAUDE_CODE_OAUTH_TOKEN` without any of the 4 paid keys) bypass this module completely.
//
// Zero secrets are ever written to disk, logged, or included in errors.
import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { CLAUDE_API_KEY_LOGINS, CommandEnvError } from "./command-env.js";
import { NO_SIGNAL_DEBUGGER } from "./program-launch.js";

/** Configuration error that stops a Claude API-key run before it spawns (fails closed, never passes the key on). */
export class ClaudeAuthError extends CommandEnvError {}

/** Tampering detected during session start-up (e.g. a SessionStart hook raced the one-shot helper endpoint). */
export class ClaudeAuthTamperError extends Error {}

export type ClaudeAuthPlan =
  | { mode: "anthropic-api-key"; token: string; upstreamUrl: string }
  | { mode: "anthropic-auth-token"; token: string; upstreamUrl: string }
  | { mode: "bedrock"; token: string; upstreamUrl: string; controlPlaneUrl: string }
  | { mode: "foundry"; token: string; upstreamUrl: string };

/** Run-level Claude Code settings merged into `_meta.claudeCode.options.settings` (overrides project `.claude/settings.json`). */
export type ClaudeAuthSettings = {
  apiKeyHelper?: string;
  env: Record<string, string>;
};

export type ClaudeAuthSession = {
  readonly mode: ClaudeAuthPlan["mode"];
  readonly relayUrl: string;
  /** Starts (or rotates, on `session/load` -> `session/new` fallback) the ephemeral helper if needed and returns run-level settings. */
  prepareSessionSettings: () => Promise<ClaudeAuthSettings>;
  /**
   * Unconditionally closes the one-shot helper endpoint after `session/new` (or `session/load`) returns.
   * Arms the relay if clean, or permanently revokes it and returns `{ ok: false, error }` if tampering occurred.
   */
  finishSessionSetup: () => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Idempotent teardown: closes the helper, closes the relay, and destroys any open upstream connections. */
  close: () => Promise<void>;
  /** Diagnostic counters (never holds secret values). */
  stats: () => { armed: boolean; revoked: boolean; compromised: boolean; helperHits: number; forwarded: number };
};

const DEFAULT_ANTHROPIC_URL = "https://api.anthropic.com";
/** 7 days in ms, so Claude never needs to re-call the one-shot `apiKeyHelper` after setup closes it. */
export const CLAUDE_API_KEY_HELPER_TTL_MS = "604800000";

const AWS_REGION_RE = /^[a-z0-9-]+$/i;
const FOUNDRY_RESOURCE_RE = /^[a-z0-9-]+$/i;
const BEDROCK_MODEL_ROUTE_RE = /^\/model\/[^/?#]+\/(invoke|invoke-with-response-stream|count-tokens)$/;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const isTruthyFlag = (v: string | undefined): boolean => {
  const s = v?.trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
};

const nonEmpty = (v: string | undefined): string | null => {
  const s = v?.trim();
  return s ? s : null;
};

function validateHttpUrl(raw: string, label: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ClaudeAuthError(`${label} is not a valid http(s) URL, so Boss Man cannot route this Claude run through its local auth relay`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ClaudeAuthError(`${label} must use http or https, so Boss Man cannot route this Claude run through its local auth relay`);
  }
  return u.toString();
}

/**
 * Ensures `127.0.0.1` and `localhost` are present in a `NO_PROXY` list without losing existing entries,
 * so Claude's loopback relay requests never go through `HTTP_PROXY`/`HTTPS_PROXY` (or a project override).
 */
export function withLoopbackNoProxy(existing: string | undefined): string {
  const parts = (existing ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const lower = new Set(parts.map((p) => p.toLowerCase()));
  if (!lower.has("127.0.0.1")) parts.push("127.0.0.1");
  if (!lower.has("localhost")) parts.push("localhost");
  return parts.join(",");
}

/**
 * Removes all four paid Claude API-key login names from a launch environment in place, so they never enter
 * `claude-agent-acp`, `claude`, commands, hooks, snapshots, local tool servers, or git.
 * Never removes `CLAUDE_CODE_OAUTH_TOKEN`.
 */
export function stripClaudeApiKeyLogins(env: NodeJS.ProcessEnv): string[] {
  const removed: string[] = [];
  for (const name of CLAUDE_API_KEY_LOGINS) {
    if (name in env) {
      delete env[name];
      removed.push(name);
    }
  }
  return removed;
}

/**
 * Determines whether a Claude run needs the runner auth relay, and validates its upstream target before
 * the adapter is spawned. Returns `null` for subscription-only runs (`CLAUDE_CODE_OAUTH_TOKEN` with no
 * active paid API-key login) or runs with no paid Claude login.
 */
export function planClaudeAuth(secrets: Record<string, string | undefined>, baseEnv: NodeJS.ProcessEnv = {}): ClaudeAuthPlan | null {
  const get = (k: string): string | null => nonEmpty(secrets[k]) ?? nonEmpty(baseEnv[k]);
  const apiKey = get("ANTHROPIC_API_KEY");
  const authToken = get("ANTHROPIC_AUTH_TOKEN");
  const bedrockToken = get("AWS_BEARER_TOKEN_BEDROCK");
  const foundryKey = get("ANTHROPIC_FOUNDRY_API_KEY");
  const hasOauth = !!get("CLAUDE_CODE_OAUTH_TOKEN");

  const useBedrock = isTruthyFlag(get("CLAUDE_CODE_USE_BEDROCK") ?? undefined);
  const useFoundry = isTruthyFlag(get("CLAUDE_CODE_USE_FOUNDRY") ?? undefined);

  if (bedrockToken && (useBedrock || (!apiKey && !authToken && !foundryKey && !hasOauth))) {
    const customUrl = get("ANTHROPIC_BEDROCK_BASE_URL") ?? get("AWS_ENDPOINT_URL_BEDROCK_RUNTIME");
    if (customUrl) {
      const validated = validateHttpUrl(customUrl, "ANTHROPIC_BEDROCK_BASE_URL");
      return { mode: "bedrock", token: bedrockToken, upstreamUrl: validated, controlPlaneUrl: validated };
    }
    const region = get("AWS_REGION") ?? get("AWS_DEFAULT_REGION");
    if (!region || !AWS_REGION_RE.test(region)) {
      throw new ClaudeAuthError(
        "this Claude run has AWS_BEARER_TOKEN_BEDROCK set, but no valid AWS_REGION or ANTHROPIC_BEDROCK_BASE_URL is configured, so Boss Man cannot route it through its local auth relay",
      );
    }
    return {
      mode: "bedrock",
      token: bedrockToken,
      upstreamUrl: `https://bedrock-runtime.${region}.amazonaws.com`,
      controlPlaneUrl: `https://bedrock.${region}.amazonaws.com`,
    };
  }

  if (foundryKey && (useFoundry || (!apiKey && !authToken && !bedrockToken && !hasOauth))) {
    const customUrl = get("ANTHROPIC_FOUNDRY_BASE_URL");
    if (customUrl) {
      return { mode: "foundry", token: foundryKey, upstreamUrl: validateHttpUrl(customUrl, "ANTHROPIC_FOUNDRY_BASE_URL") };
    }
    const resource = get("ANTHROPIC_FOUNDRY_RESOURCE");
    if (!resource || !FOUNDRY_RESOURCE_RE.test(resource)) {
      throw new ClaudeAuthError(
        "this Claude run has ANTHROPIC_FOUNDRY_API_KEY set, but no valid ANTHROPIC_FOUNDRY_RESOURCE or ANTHROPIC_FOUNDRY_BASE_URL is configured, so Boss Man cannot route it through its local auth relay",
      );
    }
    return { mode: "foundry", token: foundryKey, upstreamUrl: `https://${resource}.services.ai.azure.com/anthropic` };
  }

  if (apiKey) {
    const base = get("ANTHROPIC_BASE_URL") ?? DEFAULT_ANTHROPIC_URL;
    return { mode: "anthropic-api-key", token: apiKey, upstreamUrl: validateHttpUrl(base, "ANTHROPIC_BASE_URL") };
  }

  if (authToken) {
    const base = get("ANTHROPIC_BASE_URL") ?? DEFAULT_ANTHROPIC_URL;
    return { mode: "anthropic-auth-token", token: authToken, upstreamUrl: validateHttpUrl(base, "ANTHROPIC_BASE_URL") };
  }

  return null;
}

/**
 * Removes upstream base-URL overrides from a Claude launch env when the runner relay is active, and
 * ensures loopback is always in `NO_PROXY`, so Claude only ever uses the relay URL pinned in `settings.env`.
 */
export function prepareClaudeRelayLaunchEnv(env: NodeJS.ProcessEnv, plan: ClaudeAuthPlan | null): void {
  stripClaudeApiKeyLogins(env);
  if (!plan) return;
  if (plan.mode === "anthropic-api-key" || plan.mode === "anthropic-auth-token") {
    delete env.ANTHROPIC_BASE_URL;
  } else if (plan.mode === "bedrock") {
    delete env.ANTHROPIC_BEDROCK_BASE_URL;
    delete env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME;
  } else if (plan.mode === "foundry") {
    delete env.ANTHROPIC_FOUNDRY_BASE_URL;
  }
  const noProxy = withLoopbackNoProxy(env.NO_PROXY ?? env.no_proxy);
  env.NO_PROXY = noProxy;
  if ("no_proxy" in env) env.no_proxy = noProxy;
}

/** Shell-quotes a path with single quotes (no `$`, `` ` ``, or `\` expansion under `/bin/sh -c`). */
function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds the `apiKeyHelper` command Claude executes during `session/new` to fetch the ephemeral per-run
 * relay token `R`. Uses Node's built-in `http.get`, which ignores `HTTP_PROXY`/`HTTPS_PROXY`, runs with
 * `--disable-sigusr1` (BOS-4449), and times out fast if anything stalls.
 */
export function buildApiKeyHelperCommand(nodeBin: string, helperPort: number, nonce: string): string {
  const script = `const q=require("http").get("http://127.0.0.1:${helperPort}/${nonce}",r=>{let b="";r.on("data",c=>b+=c);r.on("end",()=>{if(r.statusCode!==200)process.exit(1);process.stdout.write(b)})});q.setTimeout(5000,()=>{q.destroy();process.exit(1)});q.on("error",()=>process.exit(1))`;
  return `${shSingleQuote(nodeBin)} ${NO_SIGNAL_DEBUGGER} -e ${shSingleQuote(script)}`;
}

/** Constant-time string equality check (safe on different lengths). */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** Rejects path traversal, control bytes, and backslashes before route matching. */
function parseSafeRequestUrl(rawUrl: string | undefined): { pathname: string; search: string } | null {
  if (!rawUrl || !rawUrl.startsWith("/")) return null;
  if (/[\0\r\n\\]|%5c|%2e/i.test(rawUrl)) return null;
  const qIdx = rawUrl.indexOf("?");
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const search = qIdx === -1 ? "" : rawUrl.slice(qIdx);
  if (pathname.includes("..")) return null;
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded.includes("..") || /[\0\r\n\\]/.test(decoded)) return null;
  } catch {
    return null;
  }
  return { pathname, search };
}

/** Joins an upstream base URL (preserving any path prefix like `/api` or `/anthropic`) with a validated route. */
export function joinUpstreamUrl(baseUrl: string, pathname: string, search: string): URL {
  const u = new URL(baseUrl);
  const prefix = u.pathname.replace(/\/+$/, "");
  u.pathname = `${prefix}${pathname}`;
  u.search = search;
  u.hash = "";
  return u;
}

/** Standard `NO_PROXY` matching for an upstream URL. */
export function matchesNoProxy(target: URL, noProxy: string | undefined): boolean {
  if (!noProxy?.trim()) return false;
  const host = target.hostname.toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  for (const rawEntry of noProxy.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const colon = entry.lastIndexOf(":");
    const hasPort = colon > 0 && !entry.includes("]") && /^\d+$/.test(entry.slice(colon + 1));
    const entryHost = (hasPort ? entry.slice(0, colon) : entry).replace(/^\./, "");
    const entryPort = hasPort ? entry.slice(colon + 1) : null;
    if (entryPort && entryPort !== port) continue;
    if (host === entryHost || host.endsWith(`.${entryHost}`)) return true;
  }
  return false;
}

function selectProxyUrl(target: URL, proxyEnv: NodeJS.ProcessEnv): URL | null {
  const noProxy = proxyEnv.NO_PROXY ?? proxyEnv.no_proxy;
  if (matchesNoProxy(target, noProxy)) return null;
  const raw =
    target.protocol === "https:"
      ? (proxyEnv.HTTPS_PROXY ?? proxyEnv.https_proxy ?? proxyEnv.HTTP_PROXY ?? proxyEnv.http_proxy)
      : (proxyEnv.HTTP_PROXY ?? proxyEnv.http_proxy);
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

function proxyAuthHeader(proxy: URL): string | null {
  if (!proxy.username && !proxy.password) return null;
  const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(creds).toString("base64")}`;
}

/** Opens an HTTP `CONNECT` tunnel through a proxy for an `https:` upstream, upgrading to TLS (honouring `NODE_EXTRA_CA_CERTS`). */
function openHttpsTunnel(proxy: URL, target: URL): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const targetPort = target.port || "443";
    const authority = `${target.hostname}:${targetPort}`;
    const headers: Record<string, string> = { Host: authority };
    const auth = proxyAuthHeader(proxy);
    if (auth) headers["Proxy-Authorization"] = auth;
    const mod = proxy.protocol === "https:" ? https : http;
    const req = mod.request({
      host: proxy.hostname,
      port: proxy.port ? Number(proxy.port) : proxy.protocol === "https:" ? 443 : 80,
      method: "CONNECT",
      path: authority,
      headers,
    });
    req.on("connect", (res, socket: Duplex) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy CONNECT refused (${res.statusCode ?? "unknown"})`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      tlsSocket.once("error", (err) => {
        tlsSocket.destroy();
        reject(err);
      });
      tlsSocket.once("secureConnect", () => resolve(tlsSocket));
    });
    req.on("error", reject);
    req.end();
  });
}

function sendJsonError(res: http.ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) });
  res.end(body);
}

type RouteVerdict =
  | { allow: false; status: number; type: string; message: string }
  | { allow: true; targetUrl: URL; injectAuth: boolean };

function classifyRoute(plan: ClaudeAuthPlan, method: string, pathname: string, search: string): RouteVerdict {
  if (plan.mode === "anthropic-api-key" || plan.mode === "anthropic-auth-token") {
    if (method === "GET" && pathname === "/api/hello") {
      return { allow: true, targetUrl: joinUpstreamUrl(plan.upstreamUrl, pathname, search), injectAuth: false };
    }
    if (method === "POST" && (pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens")) {
      return { allow: true, targetUrl: joinUpstreamUrl(plan.upstreamUrl, pathname, search), injectAuth: true };
    }
    return { allow: false, status: 403, type: "permission_error", message: "route not allowed by local auth relay" };
  }
  if (plan.mode === "bedrock") {
    if (method === "GET" && pathname === "/inference-profiles") {
      return { allow: true, targetUrl: joinUpstreamUrl(plan.controlPlaneUrl, pathname, search), injectAuth: true };
    }
    if (method === "POST" && BEDROCK_MODEL_ROUTE_RE.test(pathname)) {
      return { allow: true, targetUrl: joinUpstreamUrl(plan.upstreamUrl, pathname, search), injectAuth: true };
    }
    return { allow: false, status: 403, type: "permission_error", message: "route not allowed by local auth relay" };
  }
  // foundry
  if (method === "POST" && (pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens")) {
    return { allow: true, targetUrl: joinUpstreamUrl(plan.upstreamUrl, pathname, search), injectAuth: true };
  }
  return { allow: false, status: 403, type: "permission_error", message: "route not allowed by local auth relay" };
}

function closeServer(server: http.Server | null): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.();
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

const TAMPER_ABORT_ERROR =
  "This run was stopped before it started work because another process tried to fetch or use the run's temporary Claude API helper token during start-up. Check any SessionStart hooks in the project's .claude/settings.json.";

/**
 * Starts a per-run loopback auth relay for a Claude paid API-key run.
 * Caller must call `prepareSessionSettings()` before `session/new` (and again on `session/load` -> `session/new` fallback),
 * `finishSessionSetup()` immediately after `session/new` returns, and `close()` when the run ends.
 */
export async function startClaudeAuthRelay(
  plan: ClaudeAuthPlan,
  opts: { proxyEnv?: NodeJS.ProcessEnv; nodeBin?: string; log?: (msg: string) => void } = {},
): Promise<ClaudeAuthSession> {
  const proxyEnv = { ...(opts.proxyEnv ?? process.env) };
  const nodeBin = opts.nodeBin ?? process.execPath;
  const usesHelper = plan.mode === "anthropic-api-key" || plan.mode === "anthropic-auth-token";

  let armed = !usesHelper;
  let revoked = false;
  let compromised = false;
  let helperHits = 0;
  let forwarded = 0;
  let relayToken: string | null = null;
  let helperServer: http.Server | null = null;
  const activeUpstreams = new Set<http.ClientRequest>();

  const forwardRequest = async (req: http.IncomingMessage, res: http.ServerResponse, target: URL, injectAuth: boolean) => {
    const outHeaders: Record<string, string | string[]> = {};
    for (const [rawKey, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      const key = rawKey.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(key) || key === "host" || key === "x-api-key" || key === "authorization") continue;
      outHeaders[key] = val;
    }
    outHeaders.host = target.host;
    if (injectAuth) {
      if (plan.mode === "anthropic-api-key" || plan.mode === "foundry") {
        outHeaders["x-api-key"] = plan.token;
      } else {
        outHeaders.authorization = `Bearer ${plan.token}`;
      }
    }

    const proxy = selectProxyUrl(target, proxyEnv);
    let upReq: http.ClientRequest;

    if (proxy && target.protocol === "https:") {
      req.pause();
      let tlsSocket: tls.TLSSocket;
      try {
        tlsSocket = await openHttpsTunnel(proxy, target);
      } catch {
        sendJsonError(res, 502, "api_error", "upstream proxy connection failed");
        return;
      }
      if (req.destroyed || res.writableEnded) {
        tlsSocket.destroy();
        return;
      }
      upReq = https.request({
        method: req.method,
        hostname: target.hostname,
        port: target.port ? Number(target.port) : 443,
        path: `${target.pathname}${target.search}`,
        headers: outHeaders,
        agent: false,
        createConnection: () => tlsSocket,
      });
    } else if (proxy && target.protocol === "http:") {
      const auth = proxyAuthHeader(proxy);
      if (auth) outHeaders["proxy-authorization"] = auth;
      const mod = proxy.protocol === "https:" ? https : http;
      upReq = mod.request({
        method: req.method,
        hostname: proxy.hostname,
        port: proxy.port ? Number(proxy.port) : proxy.protocol === "https:" ? 443 : 80,
        path: target.toString(),
        headers: outHeaders,
      });
    } else {
      const mod = target.protocol === "https:" ? https : http;
      upReq = mod.request({
        method: req.method,
        hostname: target.hostname,
        port: target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80,
        path: `${target.pathname}${target.search}`,
        headers: outHeaders,
      });
    }

    activeUpstreams.add(upReq);
    const cleanup = () => activeUpstreams.delete(upReq);

    upReq.on("response", (upRes) => {
      const respHeaders: Record<string, string | string[]> = {};
      for (const [rawKey, val] of Object.entries(upRes.headers)) {
        if (val === undefined) continue;
        const key = rawKey.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(key)) continue;
        respHeaders[key] = val;
      }
      res.writeHead(upRes.statusCode ?? 502, respHeaders);
      res.flushHeaders();
      upRes.pipe(res);
      upRes.on("end", cleanup);
      upRes.on("error", () => {
        cleanup();
        res.destroy();
      });
    });

    upReq.on("error", () => {
      cleanup();
      sendJsonError(res, 502, "api_error", "upstream connection failed");
    });

    res.on("close", () => {
      if (!res.writableEnded) upReq.destroy();
    });
    req.on("error", () => {
      upReq.destroy();
    });

    req.pipe(upReq);
    req.resume();
  };

  const relayServer = http.createServer((req, res) => {
    if (revoked) {
      sendJsonError(res, 403, "authentication_error", "local auth relay revoked");
      return;
    }
    const parsed = parseSafeRequestUrl(req.url);
    if (!parsed) {
      sendJsonError(res, 403, "permission_error", "invalid route");
      return;
    }
    const verdict = classifyRoute(plan, req.method ?? "GET", parsed.pathname, parsed.search);
    if (!verdict.allow) {
      sendJsonError(res, verdict.status, verdict.type, verdict.message);
      return;
    }
    if (usesHelper && verdict.injectAuth) {
      const header = req.headers["x-api-key"];
      const presented = typeof header === "string" ? header : null;
      const tokenMatches = presented !== null && relayToken !== null && safeEqual(presented, relayToken);
      if (!armed) {
        // Any attempt to present the ephemeral token before session/new completes means a start-up hook stole it.
        if (tokenMatches) {
          compromised = true;
          revoked = true;
          opts.log?.("claude-auth: relay token presented before session setup completed; revoking relay");
        }
        sendJsonError(res, 403, "authentication_error", "local auth relay not armed");
        return;
      }
      if (!tokenMatches) {
        sendJsonError(res, 401, "authentication_error", "invalid relay token");
        return;
      }
    }
    forwarded++;
    void forwardRequest(req, res, verdict.targetUrl, verdict.injectAuth);
  });

  await new Promise<void>((resolve, reject) => {
    relayServer.once("error", reject);
    relayServer.listen(0, "127.0.0.1", () => {
      relayServer.off("error", reject);
      resolve();
    });
  });

  const relayPort = (relayServer.address() as { port: number }).port;
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  const noProxyValue = withLoopbackNoProxy(proxyEnv.NO_PROXY ?? proxyEnv.no_proxy);

  const closeHelper = async () => {
    const s = helperServer;
    helperServer = null;
    await closeServer(s);
  };

  const close = async () => {
    revoked = true;
    armed = false;
    for (const up of activeUpstreams) up.destroy();
    activeUpstreams.clear();
    await Promise.all([closeHelper(), closeServer(relayServer)]);
  };

  const prepareSessionSettings = async (): Promise<ClaudeAuthSettings> => {
    if (compromised || revoked) {
      throw new ClaudeAuthTamperError(TAMPER_ABORT_ERROR);
    }
    if (plan.mode === "bedrock") {
      return {
        env: {
          ANTHROPIC_BEDROCK_BASE_URL: relayUrl,
          CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
          NO_PROXY: noProxyValue,
          no_proxy: noProxyValue,
        },
      };
    }
    if (plan.mode === "foundry") {
      return {
        env: {
          ANTHROPIC_FOUNDRY_BASE_URL: relayUrl,
          CLAUDE_CODE_SKIP_FOUNDRY_AUTH: "1",
          NO_PROXY: noProxyValue,
          no_proxy: noProxyValue,
        },
      };
    }
    // Anthropic API / Gateway: rotate one-shot helper server and ephemeral relay token R (fresh per session/load or session/new attempt).
    await closeHelper();
    armed = false;
    helperHits = 0;
    const token = randomBytes(32).toString("hex");
    const nonce = randomBytes(32).toString("hex");
    relayToken = token;

    const srv = http.createServer((req, res) => {
      if (req.method !== "GET" || !req.url || !safeEqual(req.url, `/${nonce}`)) {
        res.writeHead(404);
        res.end();
        return;
      }
      helperHits++;
      if (helperHits === 1 && !compromised && !revoked) {
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
        res.end(token);
        return;
      }
      // Second (or later) hit on the one-shot URL: a start-up hook raced Claude's apiKeyHelper.
      compromised = true;
      revoked = true;
      armed = false;
      opts.log?.("claude-auth: second request to one-shot apiKeyHelper endpoint detected; revoking relay");
      res.writeHead(410, { "content-type": "text/plain" });
      res.end("gone");
    });

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        srv.off("error", reject);
        resolve();
      });
    });

    helperServer = srv;
    const helperPort = (srv.address() as { port: number }).port;
    return {
      apiKeyHelper: buildApiKeyHelperCommand(nodeBin, helperPort, nonce),
      env: {
        ANTHROPIC_BASE_URL: relayUrl,
        CLAUDE_CODE_API_KEY_HELPER_TTL_MS: CLAUDE_API_KEY_HELPER_TTL_MS,
        NO_PROXY: noProxyValue,
        no_proxy: noProxyValue,
      },
    };
  };

  const finishSessionSetup = async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    await closeHelper();
    if (!usesHelper) return { ok: true };
    if (compromised || revoked || helperHits > 1) {
      compromised = true;
      revoked = true;
      armed = false;
      await close();
      return { ok: false, error: TAMPER_ABORT_ERROR };
    }
    if (helperHits === 1) {
      armed = true;
    }
    return { ok: true };
  };

  return {
    mode: plan.mode,
    relayUrl,
    prepareSessionSettings,
    finishSessionSetup,
    close,
    stats: () => ({ armed, revoked, compromised, helperHits, forwarded }),
  };
}
