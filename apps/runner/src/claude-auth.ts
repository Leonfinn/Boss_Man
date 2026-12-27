// BOS-4627 (Design B2): keep all four paid Claude API-key logins strictly inside the runner process, and keep the
// per-run relay caller secret out of commands and hooks for ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN.
//
// Why: Claude Code 2.1.316 passes API-key env vars to commands, shell snapshots, env probes, hooks (including separate-`args`
// hooks and command-line hooks' parent `/bin/sh`), local tool servers, and git; and a project's `SessionStart` hook runs ~70 ms
// before `apiKeyHelper` and can read `--settings` from `/proc/<claude_pid>/cmdline`. Keeping every real key strictly inside the
// runner process closes both leaks at the source:
//   - All 4 paid Claude login names are withheld from Claude's start-up environment (`stripClaudeApiKeyLogins`).
//   - A per-run `127.0.0.1:0` loopback auth relay forwards only the narrow model-API routes upstream and injects the real key
//     in the runner process itself.
//   - Run-level Claude Code settings are delivered via a `0600` file inside the run's private `0700` folder (`extraArgs.settings`),
//     never inlined on Claude's command line, and removed right after `session/new` (matching `mcp.json`, BOS-553).
//   - For `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`, Claude authenticates to the relay with a random 32-byte per-run
//     ephemeral relay token `R` fetched from a one-shot `127.0.0.1:0` helper endpoint during `session/new` (or `session/load`).
//     Because `R` never enters Claude's environment, no Bash command or PreToolUse hook can read `R` (by name or value) or
//     spend through the relay. The helper starts under `env -i` so inherited `NODE_OPTIONS`/`LD_PRELOAD` cannot hook it. The
//     relay starts DISARMED (returning 403 to authenticated inference routes) until `session/new` finishes. Any second hit on
//     the one-shot endpoint, any attempt to use `R` while disarmed, or zero hits (Claude never fetched the token) fails closed
//     and aborts the run before any work begins. The one-shot helper closes unconditionally right after `session/new`.
//     (Residual SessionStart kill-helper race tracked in BOS-5004.)
//   - Known limitation — `AWS_BEARER_TOKEN_BEDROCK` and `ANTHROPIC_FOUNDRY_API_KEY` (tracked in BOS-5009): Claude Code
//     2.1.316 has no bearer-token or Foundry-key credential helper, so these two modes use `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1` /
//     `CLAUDE_CODE_SKIP_FOUNDRY_AUTH=1` with a per-run random 32-byte secret path prefix on `ANTHROPIC_BEDROCK_BASE_URL` /
//     `ANTHROPIC_FOUNDRY_BASE_URL` delivered via `settings.env`. The relay checks the path secret in constant time, strips it
//     before route matching, and rejects unauthenticated local callers (401). However, Claude applies `settings.env` to its own
//     `process.env`, which every Bash command and hook inherits for the whole run: while the real Bedrock/Foundry key itself
//     never enters any run process and cannot be extracted or reused after the run ends, a command or hook in that run (and,
//     with Fence Off, another process on the host reading a command's `/proc/<pid>/environ` for the whole run) can read the
//     relay's secret path prefix and make inference calls through the per-run relay until the run ends.
//   - Subscription runs (`CLAUDE_CODE_OAUTH_TOKEN` without explicit Bedrock/Foundry flags) bypass this relay completely while
//     still stripping any unused company-wide paid API-key names from Claude's launch environment.
//
// Zero secrets are ever written to disk, logged, or included in errors.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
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

/** Run-level Claude Code settings written to the run's private 0600 settings file (`extraArgs.settings`), overriding `.claude/settings.json`. */
export type ClaudeAuthSettings = {
  apiKeyHelper?: string;
  env: Record<string, string>;
  modelOverrides?: unknown;
  availableModels?: unknown;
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
/** Maximum incoming request body forwarded by the local relay (64 MiB), bounding memory and abuse. */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
/** Idle timeout for an upstream model request (10 min), so a hung upstream never holds a socket for the whole run. */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 10 * 60_000;
/** Connect and TLS handshake timeout for an HTTPS proxy CONNECT tunnel (30 s). */
export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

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
 * Parses `CLAUDE_MODEL_CONFIG` the same way `claude-agent-acp` does (`modelOverrides` / `availableModels`),
 * so those keys can be merged into our private `settings.json` file and `CLAUDE_MODEL_CONFIG` removed from
 * launch env (preventing `claude-agent-acp` from overwriting `extraArgs.settings` with an inline `--settings`).
 */
export function parseClaudeModelConfig(raw: string | undefined): { modelOverrides?: unknown; availableModels?: unknown } | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const out: { modelOverrides?: unknown; availableModels?: unknown } = {};
  if (obj.modelOverrides !== undefined) out.modelOverrides = obj.modelOverrides;
  if (obj.availableModels !== undefined) out.availableModels = obj.availableModels;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Determines whether a Claude run needs the runner auth relay, and validates its upstream target before
 * the adapter is spawned. Reads credentials and provider URLs strictly from `secrets` (never host `baseEnv`).
 * Returns `null` for subscription runs (`CLAUDE_CODE_OAUTH_TOKEN` without explicit `CLAUDE_CODE_USE_BEDROCK`
 * or `CLAUDE_CODE_USE_FOUNDRY`, even if the company also holds a company-wide paid API key for another harness)
 * or runs with no paid Claude login.
 */
export function planClaudeAuth(secrets: Record<string, string | undefined>): ClaudeAuthPlan | null {
  const get = (k: string): string | null => nonEmpty(secrets[k]);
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

  // A ranked Claude subscription run carries CLAUDE_CODE_OAUTH_TOKEN even when the company also grants a
  // company-wide ANTHROPIC_API_KEY (e.g. for OpenCode). Keep it on the subscription (no relay, no accidental
  // paid-key billing); prepareClaudeRelayLaunchEnv still strips all paid API-key names from Claude's env.
  if (hasOauth) return null;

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
 * Removes all four paid Claude API-key logins from a Claude launch env (even on subscription runs that happen to
 * inherit a company-wide paid key), removes upstream base-URL and `CLAUDE_MODEL_CONFIG` overrides when the runner
 * relay is active, and ensures loopback is always in `NO_PROXY`.
 */
export function prepareClaudeRelayLaunchEnv(env: NodeJS.ProcessEnv, plan: ClaudeAuthPlan | null): void {
  stripClaudeApiKeyLogins(env);
  if (!plan) return;
  delete env.CLAUDE_MODEL_CONFIG;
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

/** Absolute path to `env` so `apiKeyHelper` starts Node with an empty environment (`env -i`). */
export function resolveEnvBin(override?: string): string {
  if (override) return override;
  if (existsSync("/usr/bin/env")) return "/usr/bin/env";
  if (existsSync("/bin/env")) return "/bin/env";
  return "env";
}

/**
 * Builds the `apiKeyHelper` command Claude executes during `session/new` to fetch the ephemeral per-run
 * relay token `R`. Runs under `env -i` by absolute path so inherited `NODE_OPTIONS`, `LD_PRELOAD`, or
 * proxy variables cannot inject code into or redirect the helper, uses `--disable-sigusr1` (BOS-4449),
 * and times out fast if anything stalls.
 */
export function buildApiKeyHelperCommand(nodeBin: string, helperPort: number, nonce: string, envBin?: string): string {
  const script = `const q=require("http").get("http://127.0.0.1:${helperPort}/${nonce}",r=>{let b="";r.on("data",c=>b+=c);r.on("end",()=>{if(r.statusCode!==200)process.exit(1);process.stdout.write(b)})});q.setTimeout(5000,()=>{q.destroy();process.exit(1)});q.on("error",()=>process.exit(1))`;
  return `${shSingleQuote(resolveEnvBin(envBin))} -i ${shSingleQuote(nodeBin)} ${NO_SIGNAL_DEBUGGER} -e ${shSingleQuote(script)}`;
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
  try {
    const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    return `Basic ${Buffer.from(creds).toString("base64")}`;
  } catch {
    return null;
  }
}

/**
 * Opens an HTTP `CONNECT` tunnel through a proxy for an `https:` upstream, upgrading to TLS (honouring
 * `NODE_EXTRA_CA_CERTS`). Bounded by `timeoutMs`, omits SNI `servername` for IP literals, and registers an
 * abort handle so relay shutdown or downstream disconnect cancels pending handshakes cleanly.
 */
function openHttpsTunnel(
  proxy: URL,
  target: URL,
  opts: { timeoutMs: number; onAbort?: (abort: () => void) => () => void },
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connectSocket: Duplex | null = null;
    let tlsSocket: tls.TLSSocket | null = null;
    let unregisterAbort: (() => void) | null = null;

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

    const cleanup = () => {
      clearTimeout(timer);
      unregisterAbort?.();
      unregisterAbort = null;
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      connectSocket?.destroy();
      tlsSocket?.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("proxy CONNECT timed out")), opts.timeoutMs);
    timer.unref?.();
    unregisterAbort = opts.onAbort?.(() => fail(new Error("proxy CONNECT aborted"))) ?? null;

    req.on("connect", (res, socket: Duplex) => {
      if (settled) {
        socket.destroy();
        return;
      }
      connectSocket = socket;
      if (res.statusCode !== 200) {
        fail(new Error(`proxy CONNECT refused (${res.statusCode ?? "unknown"})`));
        return;
      }
      const servername = net.isIP(target.hostname) ? undefined : target.hostname;
      tlsSocket = tls.connect({ socket, ...(servername ? { servername } : {}) });
      tlsSocket.once("error", (err) => fail(err));
      tlsSocket.once("secureConnect", () => {
        if (settled) {
          tlsSocket?.destroy();
          return;
        }
        settled = true;
        cleanup();
        resolve(tlsSocket!);
      });
    });
    req.on("error", (err) => fail(err));
    req.end();
  });
}

function sendJsonError(res: http.ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) {
    // Signal a truncated stream as an error rather than a clean EOF so Claude knows to retry/fail.
    res.destroy();
    return;
  }
  const body = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) });
  res.end(body);
}

function sanitizeRouteForLog(pathname: string): string {
  return pathname.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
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

const DOUBLE_HELPER_HIT_ERROR =
  "This run was stopped before it started work because the run's temporary Claude API helper was called more than once during start-up. Check any SessionStart hooks in the project's .claude/settings.json, or whether a new Claude Code version called the helper twice.";

const EARLY_TOKEN_USE_ERROR =
  "This run was stopped before it started work because the run's temporary Claude API helper token was used before session start-up finished. Check any SessionStart hooks in the project's .claude/settings.json, or whether a new Claude Code version sent an early model request.";

const MISSING_HELPER_HIT_ERROR =
  "This run was stopped before it started work because Claude Code did not fetch its temporary API helper token during start-up.";

/**
 * Starts a per-run loopback auth relay for a Claude paid API-key run.
 * Caller must call `prepareSessionSettings()` before `session/new` (and again on `session/load` -> `session/new` fallback),
 * `finishSessionSetup()` immediately after `session/new` returns, and `close()` when the run ends.
 */
export async function startClaudeAuthRelay(
  plan: ClaudeAuthPlan,
  opts: {
    proxyEnv?: NodeJS.ProcessEnv;
    nodeBin?: string;
    envBin?: string;
    modelConfig?: { modelOverrides?: unknown; availableModels?: unknown } | null;
    maxRequestBodyBytes?: number;
    upstreamTimeoutMs?: number;
    connectTimeoutMs?: number;
    log?: (msg: string) => void;
  } = {},
): Promise<ClaudeAuthSession> {
  const proxyEnv = { ...(opts.proxyEnv ?? process.env) };
  const nodeBin = opts.nodeBin ?? process.execPath;
  const maxRequestBodyBytes = opts.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  const upstreamTimeoutMs = opts.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const usesHelper = plan.mode === "anthropic-api-key" || plan.mode === "anthropic-auth-token";

  let armed = !usesHelper;
  let revoked = false;
  let compromised = false;
  let earlyTokenUse = false;
  let helperHits = 0;
  let forwarded = 0;
  let relayToken: string | null = null;
  let relayPathToken: string | null = null;
  let helperServer: http.Server | null = null;
  const activeUpstreams = new Set<http.ClientRequest>();
  const activeTunnels = new Set<() => void>();

  const forwardRequest = async (req: http.IncomingMessage, res: http.ServerResponse, target: URL, injectAuth: boolean) => {
    const contentLengthHeader = req.headers["content-length"];
    if (typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader.trim())) {
      if (Number(contentLengthHeader.trim()) > maxRequestBodyBytes) {
        opts.log?.(`claude-auth: refused oversized ${plan.mode} request (content-length exceeds ${maxRequestBodyBytes} bytes)`);
        req.resume();
        sendJsonError(res, 413, "request_too_large", "request body exceeds local auth relay size limit");
        return;
      }
    }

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
      let cancelTunnel: (() => void) | null = null;
      const onClientAbort = () => cancelTunnel?.();
      res.once("close", onClientAbort);
      req.once("error", onClientAbort);
      try {
        tlsSocket = await openHttpsTunnel(proxy, target, {
          timeoutMs: connectTimeoutMs,
          onAbort: (abort) => {
            cancelTunnel = abort;
            activeTunnels.add(abort);
            return () => {
              activeTunnels.delete(abort);
              cancelTunnel = null;
            };
          },
        });
      } catch {
        res.off("close", onClientAbort);
        req.off("error", onClientAbort);
        req.resume();
        sendJsonError(res, 502, "api_error", "upstream proxy connection failed");
        return;
      }
      res.off("close", onClientAbort);
      req.off("error", onClientAbort);
      if (req.destroyed || res.writableEnded || revoked) {
        tlsSocket.destroy();
        req.resume();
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
    upReq.on("close", cleanup);

    let timedOut = false;
    let bodyTooLarge = false;
    upReq.setTimeout(upstreamTimeoutMs, () => {
      timedOut = true;
      opts.log?.(`claude-auth: upstream ${plan.mode} request timed out after ${upstreamTimeoutMs} ms`);
      upReq.destroy();
      sendJsonError(res, 504, "api_error", "upstream request timed out");
    });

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
      if (timedOut || bodyTooLarge) return;
      sendJsonError(res, 502, "api_error", "upstream connection failed");
    });

    res.on("close", () => {
      if (!res.writableEnded) upReq.destroy();
    });
    req.on("error", () => {
      upReq.destroy();
    });

    let bytesSeen = 0;
    req.on("data", (chunk: Buffer) => {
      if (bodyTooLarge) return;
      bytesSeen += chunk.length;
      if (bytesSeen > maxRequestBodyBytes) {
        bodyTooLarge = true;
        opts.log?.(`claude-auth: refused oversized ${plan.mode} request (> ${maxRequestBodyBytes} bytes)`);
        upReq.destroy();
        sendJsonError(res, 413, "request_too_large", "request body exceeds local auth relay size limit");
        req.resume();
        return;
      }
      if (!upReq.write(chunk)) {
        req.pause();
        upReq.once("drain", () => {
          if (!bodyTooLarge && !upReq.destroyed) req.resume();
        });
      }
    });
    req.on("end", () => {
      if (!bodyTooLarge && !upReq.destroyed) upReq.end();
    });
    req.resume();
  };

  const relayServer = http.createServer((req, res) => {
    if (revoked) {
      sendJsonError(res, 403, "authentication_error", "local auth relay revoked");
      return;
    }
    const method = req.method ?? "GET";
    const parsed = parseSafeRequestUrl(req.url);
    if (!parsed) {
      opts.log?.(`claude-auth: refused invalid ${plan.mode} request path (${method})`);
      sendJsonError(res, 403, "permission_error", "invalid route");
      return;
    }

    let effectivePathname = parsed.pathname;
    if (!usesHelper) {
      // Bedrock and Foundry authenticate callers with a per-run 256-bit secret path prefix delivered via the run's
      // private 0600 settings file, stripped before route classification and never logged. Note (BOS-5009): Claude
      // applies settings.env to its own process.env, so commands/hooks in that run inherit the URL until BOS-5009.
      const m = /^\/([^/]+)(\/.*)$/.exec(parsed.pathname);
      if (!m || !relayPathToken || !safeEqual(m[1]!, relayPathToken)) {
        opts.log?.(`claude-auth: refused unauthenticated ${plan.mode} relay request (${method})`);
        sendJsonError(res, 401, "authentication_error", "invalid relay token");
        return;
      }
      effectivePathname = m[2]!;
    }

    const verdict = classifyRoute(plan, method, effectivePathname, parsed.search);
    if (!verdict.allow) {
      const safePath = sanitizeRouteForLog(effectivePathname);
      opts.log?.(`claude-auth: refused ${plan.mode} route ${method} ${safePath}`);
      sendJsonError(res, verdict.status, verdict.type, `${verdict.message} (${method} ${safePath})`);
      return;
    }
    if (usesHelper && verdict.injectAuth) {
      const header = req.headers["x-api-key"];
      const presented = typeof header === "string" ? header : null;
      const tokenMatches = presented !== null && relayToken !== null && safeEqual(presented, relayToken);
      if (!armed) {
        // Any attempt to present the ephemeral token before session/new completes means a start-up hook stole it
        // (or a new Claude Code version sent an early model call).
        if (tokenMatches) {
          compromised = true;
          earlyTokenUse = true;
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
    void forwardRequest(req, res, verdict.targetUrl, verdict.injectAuth).catch((err) => {
      opts.log?.(`claude-auth: upstream forward error (${String((err as Error)?.message ?? err).slice(0, 200)})`);
      sendJsonError(res, 502, "api_error", "upstream request failed");
    });
  });

  await new Promise<void>((resolve, reject) => {
    relayServer.once("error", reject);
    relayServer.listen(0, "127.0.0.1", () => {
      relayServer.off("error", reject);
      relayServer.on("error", (err) => {
        opts.log?.(`claude-auth: relay server error (${(err as NodeJS.ErrnoException).code ?? err.message})`);
      });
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
    for (const abort of [...activeTunnels]) abort();
    activeTunnels.clear();
    for (const up of [...activeUpstreams]) up.destroy();
    activeUpstreams.clear();
    await Promise.all([closeHelper(), closeServer(relayServer)]);
  };

  const withModelConfig = (s: ClaudeAuthSettings): ClaudeAuthSettings => (opts.modelConfig ? { ...opts.modelConfig, ...s } : s);

  const prepareSessionSettings = async (): Promise<ClaudeAuthSettings> => {
    if (compromised || revoked) {
      throw new ClaudeAuthTamperError(earlyTokenUse ? EARLY_TOKEN_USE_ERROR : DOUBLE_HELPER_HIT_ERROR);
    }
    if (plan.mode === "bedrock") {
      relayPathToken = randomBytes(32).toString("hex");
      return withModelConfig({
        env: {
          ANTHROPIC_BEDROCK_BASE_URL: `${relayUrl}/${relayPathToken}`,
          CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
          NO_PROXY: noProxyValue,
          no_proxy: noProxyValue,
        },
      });
    }
    if (plan.mode === "foundry") {
      relayPathToken = randomBytes(32).toString("hex");
      return withModelConfig({
        env: {
          ANTHROPIC_FOUNDRY_BASE_URL: `${relayUrl}/${relayPathToken}`,
          CLAUDE_CODE_SKIP_FOUNDRY_AUTH: "1",
          NO_PROXY: noProxyValue,
          no_proxy: noProxyValue,
        },
      });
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
      // Second (or later) hit on the one-shot URL: a start-up hook raced Claude's apiKeyHelper (or a new Claude pin called it twice).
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
        srv.on("error", (err) => {
          opts.log?.(`claude-auth: helper server error (${(err as NodeJS.ErrnoException).code ?? err.message})`);
        });
        resolve();
      });
    });

    helperServer = srv;
    const helperPort = (srv.address() as { port: number }).port;
    return withModelConfig({
      apiKeyHelper: buildApiKeyHelperCommand(nodeBin, helperPort, nonce, opts.envBin),
      env: {
        ANTHROPIC_BASE_URL: relayUrl,
        CLAUDE_CODE_API_KEY_HELPER_TTL_MS: CLAUDE_API_KEY_HELPER_TTL_MS,
        NO_PROXY: noProxyValue,
        no_proxy: noProxyValue,
      },
    });
  };

  const finishSessionSetup = async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    await closeHelper();
    if (!usesHelper) return { ok: true };
    if (compromised || revoked || helperHits > 1) {
      compromised = true;
      revoked = true;
      armed = false;
      await close();
      return { ok: false, error: earlyTokenUse ? EARLY_TOKEN_USE_ERROR : DOUBLE_HELPER_HIT_ERROR };
    }
    if (helperHits === 0) {
      revoked = true;
      armed = false;
      opts.log?.("claude-auth: apiKeyHelper was not called during session setup (0 hits); closing relay");
      await close();
      return { ok: false, error: MISSING_HELPER_HIT_ERROR };
    }
    armed = true;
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
