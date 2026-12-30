/**
 * BOS-4885: what the ChatGPT sign-in says to OpenAI and how its answers are checked. Written from OpenAI's published
 * "Sign in with ChatGPT" pages and its discovery document (auth.openai.com/.well-known/openid-configuration, read 26 Dec 2026).
 * Nothing here logs, and no error carries what OpenAI wrote: a caller gets a kind and, at most, one known error code.
 */
import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from "node:crypto";
import { z } from "zod";

export type OpenAiEndpoints = { issuer: string; authorize: string; token: string; revoke: string; jwks: string };
/** Fixed in code on purpose: no setting can send the owner's sign-in to another address. Tests pass a stand-in to the class. */
export const OPENAI_ENDPOINTS: OpenAiEndpoints = {
  issuer: "https://auth.openai.com",
  authorize: "https://auth.openai.com/api/accounts/authorize",
  token: "https://auth.openai.com/api/accounts/oauth/token",
  revoke: "https://auth.openai.com/api/accounts/oauth/revoke",
  jwks: "https://auth.openai.com/.well-known/jwks.json",
};
/** The client id of a first registration; OpenAI answers with one of Boss Man's own. */
export const UNREGISTERED_CLIENT = "dynamic_agent_client";
export const PLAN_USE_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_USE_SCOPE}`;
const RESOURCE = "https://api.openai.com/v1";

/** The refresh errors OpenAI lists as final: the saved login can't come back, only a new sign-in helps. */
export const FINAL_REFRESH_CODES: ReadonlySet<string> = new Set(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"]);

const ANSWER_MAX = 256 * 1024;
const secretText = z.string().min(1).max(32_000).regex(/^[\x21-\x7e]+$/);
const TokenAnswer = z.object({
  access_token: secretText,
  refresh_token: secretText.optional(),
  id_token: secretText.optional(),
  expires_in: z.number().positive().max(366 * 86_400),
  scope: z.string().max(4_000).optional(),
  earliest_refresh_at: z.unknown().optional(),
});
export type Tokens = { access: string; expiresAt: number; refresh: string | null; idToken: string | null; scopes: string[] | null; earliestRefreshAt: number | null };

/** OpenAI couldn't be reached, didn't finish its answer, or answered that it is busy or broken. Says nothing about the login. */
export class OpenAiUnreachable extends Error {}
/** OpenAI answered and it isn't what was asked for. `code` is one of a few known words, or null. */
export class OpenAiRefused extends Error {
  constructor(readonly code: string | null) {
    super("refused");
  }
}

const base64url = (b: Buffer) => b.toString("base64url");
export const randomText = () => base64url(randomBytes(32));

export type SignInRequest = { clientId: string; hostId: string; redirectUri: string; state: string; nonce: string; verifier: string; askAgain: boolean };

/** OpenAI's page, where the owner approves Boss Man. */
export function authorizeUrl(e: OpenAiEndpoints, r: SignInRequest): string {
  const url = new URL(e.authorize);
  const q: Record<string, string> = {
    client_id: r.clientId,
    ...(r.clientId === UNREGISTERED_CLIENT ? { agent_name_hint: "Boss Man" } : {}),
    ext_agent_host_id: r.hostId,
    response_type: "code",
    redirect_uri: r.redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state: r.state,
    nonce: r.nonce,
    code_challenge_method: "S256",
    code_challenge: base64url(createHash("sha256").update(r.verifier).digest()),
    ...(r.askAgain ? { prompt: "consent" } : {}),
  };
  for (const [k, v] of Object.entries(q)) url.searchParams.set(k, v);
  return url.toString();
}

async function call(url: string, timeoutMs: number, form?: Record<string, string>): Promise<{ status: number; body: unknown }> {
  let status: number;
  let text: string;
  try {
    const res = await fetch(url, {
      method: form ? "POST" : "GET",
      headers: { accept: "application/json", ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      // A login must never follow a redirect to somewhere else.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = res.status;
    const parts: Uint8Array[] = [];
    let size = 0;
    if (res.body) {
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += part.length;
        if (size > ANSWER_MAX) throw new Error("too long");
        parts.push(part);
      }
    }
    text = Buffer.concat(parts).toString("utf8");
  } catch {
    // The reason is dropped on purpose: a fetch error can quote the address it was sent to.
    throw new OpenAiUnreachable("unreachable");
  }
  if (status >= 500 || status === 429 || status === 408) throw new OpenAiUnreachable("unreachable");
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // An empty or plain-text answer; the caller decides what that means.
  }
  return { status, body };
}

/** The error word in OpenAI's answer, whichever of its two shapes it came in; only a short plain word is ever returned. */
function errorCode(body: unknown): string | null {
  const b = body as { error?: unknown; code?: unknown } | null;
  const inner = b?.error as { code?: unknown } | string | null | undefined;
  for (const c of [typeof inner === "string" ? inner : inner?.code, b?.code]) if (typeof c === "string" && /^[a-z_]{1,60}$/.test(c)) return c;
  return null;
}

/** OpenAI's page doesn't say which form this takes, so seconds, milliseconds and a written date are all read; anything else is "not given". */
export function readEarliestRefresh(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? (/^\d+$/.test(v) ? Number(v) : Date.parse(v)) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 100_000_000_000 ? n * 1000 : n;
}

async function tokens(e: OpenAiEndpoints, form: Record<string, string>, now: number, timeoutMs: number): Promise<Tokens> {
  const { status, body } = await call(e.token, timeoutMs, { ...form, resource: RESOURCE });
  if (status !== 200) throw new OpenAiRefused(errorCode(body));
  const a = TokenAnswer.safeParse(body);
  if (!a.success) throw new OpenAiRefused(null);
  return {
    access: a.data.access_token,
    expiresAt: now + a.data.expires_in * 1000,
    refresh: a.data.refresh_token ?? null,
    idToken: a.data.id_token ?? null,
    scopes: a.data.scope === undefined ? null : a.data.scope.split(/\s+/).filter(Boolean),
    earliestRefreshAt: readEarliestRefresh(a.data.earliest_refresh_at),
  };
}

export const exchangeCode = (e: OpenAiEndpoints, r: { clientId: string; code: string; verifier: string; redirectUri: string }, now: number, timeoutMs: number) =>
  tokens(e, { grant_type: "authorization_code", client_id: r.clientId, code: r.code, code_verifier: r.verifier, redirect_uri: r.redirectUri }, now, timeoutMs);

export const refreshTokens = (e: OpenAiEndpoints, r: { clientId: string; refresh: string }, now: number, timeoutMs: number) =>
  tokens(e, { grant_type: "refresh_token", client_id: r.clientId, refresh_token: r.refresh }, now, timeoutMs);

/** True only when OpenAI confirmed that the login is ended. */
export async function revoke(e: OpenAiEndpoints, r: { clientId: string; refresh: string }, timeoutMs: number): Promise<boolean> {
  try {
    return (await call(e.revoke, timeoutMs, { token: r.refresh, token_type_hint: "refresh_token", client_id: r.clientId })).status === 200;
  } catch {
    return false;
  }
}

const Jwks = z.object({ keys: z.array(z.object({ kid: z.string(), kty: z.string() }).loose()).max(50) });
export type SigningKeys = z.infer<typeof Jwks>["keys"];

export async function signingKeys(e: OpenAiEndpoints, timeoutMs: number): Promise<SigningKeys> {
  const { status, body } = await call(e.jwks, timeoutMs);
  const keys = Jwks.safeParse(body);
  // Before the one-time code is used, so a bad answer here costs nothing and the owner can press Finish again.
  if (status !== 200 || !keys.success) throw new OpenAiUnreachable("no keys");
  return keys.data.keys;
}

const Claims = z.object({
  iss: z.string(),
  sub: z.string().min(1).max(500),
  aud: z.union([z.string(), z.array(z.string())]),
  azp: z.string().optional(),
  exp: z.number(),
  nonce: z.string(),
  email: z.string().optional(),
});
const CLOCK_SKEW_MS = 2 * 60_000;

/** Whose account it is, once the ID token is proven to be OpenAI's, for this client and this very sign-in. Null for anything else. */
export function readIdToken(token: string | null, keys: SigningKeys, want: { issuer: string; clientId: string; nonce: string; now: number }): { subject: string; email: string | null } | null {
  try {
    const [head, body, sig, extra] = (token ?? "").split(".");
    if (!head || !body || !sig || extra !== undefined) return null;
    const header = JSON.parse(Buffer.from(head, "base64url").toString("utf8")) as { alg?: unknown; kid?: unknown };
    if (header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const jwk = keys.find((k) => k.kid === header.kid && k.kty === "RSA");
    if (!jwk) return null;
    const key = createPublicKey({ key: jwk as JsonWebKey, format: "jwk" });
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return null;
    if (!verify("RSA-SHA256", Buffer.from(`${head}.${body}`), key, Buffer.from(sig, "base64url"))) return null;
    const c = Claims.parse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
    const audience = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (c.iss !== want.issuer || !audience.includes(want.clientId) || c.nonce !== want.nonce) return null;
    if (c.azp !== undefined ? c.azp !== want.clientId : audience.length > 1) return null;
    if (c.exp * 1000 + CLOCK_SKEW_MS <= want.now) return null;
    return { subject: c.sub, email: c.email && /^[^\s\p{Cc}]{3,320}$/u.test(c.email) ? c.email : null };
  } catch {
    return null;
  }
}
