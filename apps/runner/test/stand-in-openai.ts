// BOS-4885: a stand-in for OpenAI's sign-in server, with OpenAI's rules as its pages describe them: one-time codes tied to PKCE and
// the exact address, a client id of Boss Man's own on the first registration, and a refresh token that works once. Every key and
// token is random and made when the test runs. No request ever leaves this machine.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { OpenAiEndpoints } from "../src/chatgpt-openai.js";

const random = (kind: string) => `${kind}_${randomBytes(24).toString("base64url")}`;
const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

type Grant = { client: string; redirect: string; challenge: string; nonce: string; account: string; scope: string };

export async function standInOpenAi(o: { now?: () => number } = {}) {
  const now = o.now ?? Date.now;
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = random("key");
  const codes = new Map<string, Grant>();
  const live = new Map<string, { client: string; account: string }>();
  const used = new Set<string>();
  const requests: Array<{ path: string; form: Record<string, string> }> = [];
  const secrets = new Set<string>();
  const secret = (kind: string) => {
    const s = random(kind);
    secrets.add(s);
    return s;
  };

  const server = {
    /** What the token address does next: `down` 503, `lost` does the work and drops the line before the answer, a word is an error code. */
    mode: "ok" as "ok" | "down" | "lost" | "garbage" | { error: string; status?: number },
    revokeDown: false,
    jwksDown: false,
    /** Changes the ID token's claims or signature, to act out a forged one. */
    forge: null as null | "signature" | "alg" | Record<string, unknown>,
    scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    earliestRefreshIn: 3000 as number | null,
    /** Held until released, so a test can look while a renewal is under way. */
    gate: null as Promise<void> | null,
    /** The same, for the request that ends a login. */
    revokeGate: null as Promise<void> | null,
    requests,
    /** Every token, code and PKCE secret there ever was: none may turn up anywhere but in the login file. */
    secrets,
    liveLogins: () => [...live.keys()],
    refreshes: () => requests.filter((r) => r.form.grant_type === "refresh_token").length,
    revocations: () => requests.filter((r) => r.path === "/revoke").map((r) => r.form.token),
    /** OpenAI ends every login by itself, as after a password change. */
    endAll: () => live.clear(),
    endpoints: {} as OpenAiEndpoints,
    /** The owner opens the link and says yes; answers with the address their browser ends on. */
    approve(link: string, account = "owner", extra: { clientId?: string | null } = {}): string {
      const q = new URL(link).searchParams;
      const first = q.get("client_id") === "dynamic_agent_client";
      const client = first ? random("oaiapp") : q.get("client_id")!;
      const code = secret("code");
      codes.set(code, { client, redirect: q.get("redirect_uri")!, challenge: q.get("code_challenge")!, nonce: q.get("nonce")!, account, scope: server.scope });
      const back = new URL(q.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("scope", server.scope);
      back.searchParams.set("state", q.get("state")!);
      const id = extra.clientId === undefined ? client : extra.clientId;
      if (id !== null) back.searchParams.set("client_id", id);
      return back.toString();
    },
    decline(link: string, error = "access_denied"): string {
      const q = new URL(link).searchParams;
      return `${q.get("redirect_uri")}?error=${error}&state=${q.get("state")}`;
    },
    close: () => new Promise<void>((r) => (http.closeAllConnections(), http.close(() => r()))),
  };

  const idToken = (g: Grant) => {
    const f = server.forge;
    const claims = { iss: server.endpoints.issuer, sub: `sub-${g.account}`, aud: g.client, exp: Math.floor(now() / 1000) + 600, nonce: g.nonce, email: `${g.account}@example.com`, ...(f && typeof f === "object" ? f : {}) };
    const body = `${b64({ alg: f === "alg" ? "none" : "RS256", kid })}.${b64(claims)}`;
    const token = `${body}.${f === "alg" ? b64("none") : sign("RSA-SHA256", Buffer.from(body), f === "signature" ? stranger.privateKey : pair.privateKey).toString("base64url")}`;
    secrets.add(token);
    return token;
  };
  const answer = (client: string, account: string, scope: string, extra: object = {}) => {
    const refresh = secret("refresh");
    live.set(refresh, { client, account });
    return {
      access_token: secret("access"),
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: 3600,
      scope,
      ...(server.earliestRefreshIn === null ? {} : { earliest_refresh_at: Math.floor(now() / 1000) + server.earliestRefreshIn }),
      ...extra,
    };
  };

  const http = createServer((req, res) => void handle(req, res));
  async function handle(req: IncomingMessage, res: ServerResponse) {
    let text = "";
    for await (const part of req) text += String(part);
    const form = Object.fromEntries(new URLSearchParams(text));
    const path = req.url!;
    requests.push({ path, form });
    const send = (status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(body === null ? "" : JSON.stringify(body));
    // OpenAI's own words, with the token in them: they must never be passed on.
    const refuse = (code: string, status = 400) => send(status, { error: { code, message: `refused ${form.refresh_token ?? form.code ?? ""}` } });
    if (path === "/jwks") return server.jwksDown ? send(503, null) : send(200, { keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] });
    if (path === "/revoke") {
      if (server.revokeGate) await server.revokeGate;
      if (server.revokeDown) return send(503, null);
      live.delete(form.token!);
      return send(200, null);
    }
    if (server.gate) await server.gate;
    if (server.mode === "down") return send(503, null);
    if (typeof server.mode === "object") return refuse(server.mode.error, server.mode.status);
    if (form.resource !== "https://api.openai.com/v1") return refuse("invalid_target");
    let out: object;
    if (form.grant_type === "authorization_code") {
      const g = codes.get(form.code!);
      codes.delete(form.code!);
      if (!g || g.client !== form.client_id || g.redirect !== form.redirect_uri || g.challenge !== createHash("sha256").update(form.code_verifier!).digest("base64url")) return refuse("invalid_grant");
      secrets.add(form.code_verifier!);
      out = answer(g.client, g.account, g.scope, { id_token: idToken(g) });
    } else {
      const token = form.refresh_token!;
      if (used.has(token)) {
        // A reused token ends the whole login, as OAuth asks for.
        live.clear();
        return refuse("refresh_token_reused", 401);
      }
      const l = live.get(token);
      if (!l || l.client !== form.client_id) return refuse("invalid_grant");
      live.delete(token);
      used.add(token);
      out = answer(l.client, l.account, server.scope);
    }
    if (server.mode === "lost") return void res.destroy();
    if (server.mode === "garbage") return void res.writeHead(200).end("<html>");
    send(200, out);
  }
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  server.endpoints = { issuer: base, authorize: `${base}/authorize`, token: `${base}/token`, revoke: `${base}/revoke`, jwks: `${base}/jwks` };
  return server;
}
export type StandInOpenAi = Awaited<ReturnType<typeof standInOpenAi>>;
