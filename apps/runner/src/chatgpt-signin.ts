/**
 * BOS-4885: the owner's ChatGPT sign-in on this runner. This class is the only thing that holds the login:
 * - it is saved in `<runner-data>/chatgpt/login.json` (folder 0700, file 0600) on the kept volume, so it survives restarts,
 *   recreates and image rebuilds. No run is ever granted that folder (fence.ts), and no fence means no sign-in;
 * - `accessToken()` is the one way out: a token that lasts an hour, or the plain reason there is none. The refresh token never
 *   leaves this class except to OpenAI, and only one renewal runs at a time, because each one uses the old token up;
 * - everything that reads or changes the login takes turns in one queue, so a sign-in, a renewal, Disconnect and the removal
 *   before unfenced work can't cross;
 * - what the server and the owner hear is a state, a fixed reason and the account's email (packages/shared chatgpt-signin.ts).
 *
 * The owner's browser ends on a 127.0.0.1 address that nothing answers, and the owner pastes that address back. So nothing listens
 * here, and it works the same on a server with no screen.
 */
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { CHATGPT_CALLBACK_MAX, CHATGPT_ERRORS, CHATGPT_REASONS, CHATGPT_STATES, type ChatgptError, type ChatgptReading, type ChatgptReason } from "@boss-man/shared";
import { z } from "zod";
import {
  authorizeUrl,
  exchangeCode,
  FINAL_REFRESH_CODES,
  OPENAI_ENDPOINTS,
  OpenAiRefused,
  OpenAiUnreachable,
  PLAN_USE_SCOPE,
  randomText,
  readIdToken,
  refreshTokens,
  revoke,
  signingKeys,
  UNREGISTERED_CLIENT,
  type OpenAiEndpoints,
  type Tokens,
} from "./chatgpt-openai.js";
import type { FenceLevel } from "./fence.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** OpenAI ends a refresh token that wasn't used for 30 days. */
const REFRESH_LIFE = 30 * DAY;
const LINK_LIFE = 15 * MINUTE;
/** A token with less than this left is renewed before it is handed out. */
const TOKEN_MARGIN = 5 * MINUTE;
const LONGEST_WAIT = 60 * MINUTE;
const CALLBACK_PATH = "/auth/callback";
/** The client id OpenAI gives Boss Man; it goes into requests and the saved file, so only a plain word is taken. */
const CLIENT_ID = /^[A-Za-z0-9_-]{3,200}$/;

/**
 * A field this version doesn't know (the runner went back to an older version) is dropped, so the login still works. It isn't
 * carried along: it could hold a token that Disconnect wouldn't know to remove, and the next save writes the file without it.
 */
const Saved = z.object({
  v: z.literal(1),
  /** A made-up id for this Boss Man, made once; OpenAI asks for one that stays the same. */
  hostId: z.string().regex(/^urn:uuid:[0-9a-f-]{36}$/),
  clientId: z.string().regex(CLIENT_ID).nullable(),
  subject: z.string().nullable(),
  email: z.string().nullable(),
  consentAt: z.number().nullable(),
  access: z.object({ token: z.string(), expiresAt: z.number() }).nullable(),
  refresh: z.string().nullable(),
  earliestRefreshAt: z.number().nullable(),
  refreshedAt: z.number().nullable(),
  /** Set before a renewal is sent and cleared with its answer: found set, an earlier renewal's answer was lost. */
  refreshStartedAt: z.number().nullable(),
  state: z.enum(CHATGPT_STATES),
  reason: z.enum(CHATGPT_REASONS).nullable(),
  ownerSignedOut: z.boolean(),
});
type Saved = z.infer<typeof Saved>;

const blank = (): Saved => ({ v: 1, hostId: `urn:uuid:${randomUUID()}`, clientId: null, subject: null, email: null, state: "signed_out", reason: null, ownerSignedOut: false, ...NO_LOGIN });
const NO_LOGIN = { consentAt: null, access: null, refresh: null, earliestRefreshAt: null, refreshedAt: null, refreshStartedAt: null };

/** The only error the public methods throw: its text is one of our own sentences, never something OpenAI or the system wrote. */
export class ChatgptSigninError extends Error {
  constructor(readonly code: ChatgptError) {
    super(CHATGPT_ERRORS[code]);
  }
}

export type ChatgptSigninOpts = {
  /** `<runner-data>/chatgpt`; nothing else is kept there. */
  root: string;
  /** What this host can fence agents with. */
  fence: FenceLevel;
  emit: (reading: ChatgptReading) => void;
  log?: (message: string) => void;
  /** Something is working outside the fence right now, so nothing may be saved or handed out. */
  unfencedLive?: () => boolean;
  /** Tests only: a stand-in for OpenAI. There is no setting for this. */
  endpoints?: OpenAiEndpoints;
  now?: () => number;
  /** Tests only: how the saved file is written, to act out a disk that refuses. */
  writeFile?: (file: string, text: string) => void;
  timeoutMs?: number;
};

type Pending = { state: string; nonce: string; verifier: string; port: number; redirectUri: string; clientId: string; hostId: string; fresh: boolean; consentAt: number; expiresAt: number };

export class ChatgptSignin {
  private s: Saved;
  /** `s` is newer than the file (the disk refused): saved again on every tick. */
  private dirty = false;
  /** What is wrong while the login itself is still good. */
  private trouble: ChatgptReason | null = null;
  private failures = 0;
  private nextTryAt = 0;
  private pending: Pending | null = null;
  /** The owner said no on OpenAI's page last time, so the next link asks again instead of being refused at once. */
  private declined = false;
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private renewing: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: ChatgptSigninOpts) {
    this.s = this.load();
  }

  private get file() {
    return path.join(this.opts.root, "login.json");
  }
  private get endpoints() {
    return this.opts.endpoints ?? OPENAI_ENDPOINTS;
  }
  private get timeoutMs() {
    return this.opts.timeoutMs ?? 30_000;
  }
  private now() {
    return (this.opts.now ?? Date.now)();
  }

  // --- the saved file ---

  private load(): Saved {
    if (!existsSync(this.file)) {
      this.sweep();
      return blank();
    }
    try {
      const s = Saved.parse(JSON.parse(readFileSync(this.file, "utf8")));
      this.sweep();
      return s;
    } catch {
      // Whatever is in it can't be used, but it may still hold a token: it is written over at once.
      this.opts.log?.("ChatGPT sign-in: the saved file can't be read, so the owner has to sign in again");
      const s: Saved = { ...blank(), state: "sign_in_again", reason: "damaged" };
      try {
        this.write(s);
      } catch {
        this.dirty = true;
      }
      return s;
    }
  }

  /** A write that was cut off leaves its own temporary copy, with tokens in it. */
  private sweep() {
    if (!existsSync(this.opts.root)) return;
    for (const f of readdirSync(this.opts.root)) if (f.endsWith(".tmp")) rmSync(path.join(this.opts.root, f), { force: true });
  }

  /** All of the new file or all of the old one, never half: written beside it, flushed, then put in its place. */
  private write(s: Saved) {
    mkdirSync(this.opts.root, { recursive: true, mode: 0o700 });
    chmodSync(this.opts.root, 0o700);
    this.sweep();
    const tmp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      (this.opts.writeFile ?? writeFlushed)(tmp, `${JSON.stringify(s)}\n`);
      renameSync(tmp, this.file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    const dir = openSync(this.opts.root, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }

  private save(s: Saved) {
    this.write(s);
    this.s = s;
    this.dirty = false;
  }

  /** For an answer that must not be lost: kept in memory when the disk refuses, and tried again every minute. */
  private keep(s: Saved): boolean {
    try {
      this.save(s);
      return true;
    } catch {
      this.s = s;
      this.dirty = true;
      return false;
    }
  }

  // --- what others may know ---

  reading(): ChatgptReading {
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    const s = this.s;
    return {
      type: "runner.chatgpt",
      state: s.state,
      reason: s.state === "signed_in" ? this.trouble : s.reason,
      email: s.email,
      consentAt: iso(s.consentAt),
      renewedAt: iso(s.refreshedAt),
      readAt: iso(this.now())!,
      ...(s.ownerSignedOut ? { ownerSignedOut: true } : {}),
    };
  }

  private report() {
    const r = this.reading();
    this.opts.log?.(`ChatGPT sign-in: ${r.state}${r.reason ? ` (${r.reason})` : ""}`);
    this.opts.emit(r);
  }

  /** A login is saved here, or is just being saved: work outside the fence must wait for `removeForUnfenced`. */
  held(): boolean {
    return this.s.refresh !== null || this.s.access !== null || this.dirty || this.waiting > 0;
  }

  /** Why a login may not be saved or used here right now. */
  private barrier(): ChatgptError | null {
    if (this.opts.fence === "unavailable") return "no_fence";
    return this.opts.unfencedLive?.() ? "unfenced_run" : null;
  }
  private assertFenced() {
    const why = this.barrier();
    if (why) throw new ChatgptSigninError(why);
  }

  private inTurn<T>(work: () => Promise<T> | T): Promise<T> {
    this.waiting++;
    const mine = this.queue.then(work).finally(() => this.waiting--);
    this.queue = mine.catch(() => {});
    return mine;
  }

  // --- signing in ---

  /** OpenAI's link for the owner. It replaces a link that is still waiting; a login already saved stays until the new one is complete. */
  start(o: { freshAccount?: boolean } = {}): Promise<{ url: string; expiresAt: string }> {
    return this.inTurn(() => {
      this.assertFenced();
      const fresh = !!o.freshAccount || !this.s.clientId;
      // Saved before the owner goes off to OpenAI: a full disk is said now, not after the trouble of signing in.
      try {
        this.save(this.s);
      } catch {
        throw new ChatgptSigninError("disk");
      }
      const port = randomInt(49_152, 65_536);
      const now = this.now();
      const p: Pending = {
        state: randomText(),
        nonce: randomText(),
        verifier: randomText(),
        port,
        redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
        clientId: fresh ? UNREGISTERED_CLIENT : this.s.clientId!,
        hostId: this.s.hostId,
        fresh,
        consentAt: now,
        expiresAt: now + LINK_LIFE,
      };
      this.pending = p;
      return { url: authorizeUrl(this.endpoints, { ...p, askAgain: this.declined }), expiresAt: new Date(p.expiresAt).toISOString() };
    });
  }

  /** The address the owner's browser ended on. A wrong paste leaves the link waiting; an answer that ends the sign-in clears it. */
  finish(address: string): Promise<ChatgptReading> {
    return this.inTurn(async () => {
      this.assertFenced();
      const p = this.pending;
      if (!p) throw new ChatgptSigninError("not_started");
      if (this.now() >= p.expiresAt) this.end("link_expired");
      const q = readCallback(address, p, this.endpoints.issuer);
      if (typeof q === "string") throw new ChatgptSigninError(q);
      if (q.error !== null) {
        this.declined = q.error === "access_denied";
        this.end(this.declined ? "declined" : "openai_said_no");
      }
      // A first registration comes back with the id OpenAI made for Boss Man; later ones may leave it out but can't change it.
      const clientId = q.clientId ?? p.clientId;
      if (!CLIENT_ID.test(clientId) || clientId === UNREGISTERED_CLIENT || (!p.fresh && clientId !== p.clientId)) this.end("not_registered");

      let got: Tokens;
      let who: ReturnType<typeof readIdToken>;
      try {
        // The keys first: once the code is used, there is no second try.
        const keys = await signingKeys(this.endpoints, this.timeoutMs);
        got = await exchangeCode(this.endpoints, { clientId, code: q.code, verifier: p.verifier, redirectUri: p.redirectUri }, this.now(), this.timeoutMs);
        who = readIdToken(got.idToken, keys, { issuer: this.endpoints.issuer, clientId, nonce: p.nonce, now: this.now() });
      } catch (err) {
        if (err instanceof OpenAiUnreachable) throw new ChatgptSigninError("unreachable");
        this.end(err instanceof OpenAiRefused && err.code === "invalid_grant" ? "code_refused" : "bad_answer");
      }
      /** From here on OpenAI has given out a login: one that isn't saved is ended again. */
      const giveUp = (why: ChatgptError): never => {
        if (got.refresh) void revoke(this.endpoints, { clientId, refresh: got.refresh }, this.timeoutMs);
        return this.end(why);
      };
      if (!got.refresh || !who) return giveUp("bad_answer");
      if (!p.fresh && this.s.subject !== null && who.subject !== this.s.subject) return giveUp("other_account");
      if (!(got.scopes ?? q.scopes ?? []).includes(PLAN_USE_SCOPE)) return giveUp("no_permission");
      const barrier = this.barrier();
      if (barrier) return giveUp(barrier);

      const old = this.s;
      const now = this.now();
      try {
        this.save({
          v: 1,
          hostId: p.hostId,
          clientId,
          subject: who.subject,
          email: who.email,
          consentAt: p.consentAt,
          access: { token: got.access, expiresAt: got.expiresAt },
          refresh: got.refresh,
          earliestRefreshAt: got.earliestRefreshAt,
          refreshedAt: now,
          refreshStartedAt: null,
          state: "signed_in",
          reason: null,
          ownerSignedOut: false,
        });
      } catch {
        return giveUp("disk");
      }
      this.pending = null;
      this.declined = false;
      this.settled();
      // Another account's login was replaced: end it at OpenAI too. The same registration's isn't, that could end the new one with it.
      if (old.refresh && old.clientId && old.clientId !== clientId) void revoke(this.endpoints, { clientId: old.clientId, refresh: old.refresh }, this.timeoutMs);
      this.report();
      return this.reading();
    });
  }

  private end(why: ChatgptError): never {
    this.pending = null;
    throw new ChatgptSigninError(why);
  }

  // --- keeping it ---

  /** The one way out: an hour's token for the owner's plan, or why there is none. The caller gets no refresh token, ever. */
  async accessToken(): Promise<{ ok: true; token: string; expiresAt: number } | { ok: false; error: string }> {
    const no = (code: ChatgptError) => ({ ok: false as const, error: CHATGPT_ERRORS[code] });
    const usable = () => (this.s.access && this.s.access.expiresAt - TOKEN_MARGIN > this.now() ? this.s.access : null);
    if (!this.barrier() && this.s.refresh && !usable() && this.now() >= this.nextTryAt) await this.renew();
    const barrier = this.barrier();
    if (barrier) return no(barrier);
    if (this.s.state !== "signed_in" || this.s.consentAt === null) return no(this.s.state === "sign_in_again" ? "sign_in_again" : "signed_out");
    const a = usable();
    return a ? { ok: true, token: a.token, expiresAt: a.expiresAt } : no("try_later");
  }

  /** Everyone who needs a renewal while one is running shares it: a second one would send a used-up token. */
  private renew(): Promise<void> {
    this.renewing ??= this.inTurn(() => this.doRenew()).finally(() => (this.renewing = null));
    return this.renewing;
  }

  private async doRenew() {
    const s = this.s;
    if (!s.refresh || !s.clientId) return;
    // Saved before the request: a disk that refuses stops it here, with the old token still unused.
    try {
      this.save({ ...s, refreshStartedAt: s.refreshStartedAt ?? this.now() });
    } catch {
      return this.failed("disk");
    }
    let got: Tokens;
    try {
      got = await refreshTokens(this.endpoints, { clientId: s.clientId, refresh: s.refresh }, this.now(), this.timeoutMs);
    } catch (err) {
      const code = err instanceof OpenAiRefused ? err.code : null;
      if (code && FINAL_REFRESH_CODES.has(code)) {
        // The earlier renewal whose answer was lost used the token up, unless it simply ran out of time.
        const old = s.refreshedAt !== null && this.now() - s.refreshedAt >= REFRESH_LIFE;
        return this.lapse(s.refreshStartedAt !== null && !old && !code.includes("expired") ? "cut_off" : "expired");
      }
      if (err instanceof OpenAiUnreachable) return this.failed("unreachable");
      // OpenAI answered and refused something else: the token wasn't used, so no renewal is open. An answer that can't be read stays open.
      if (code) this.keep({ ...s, refreshStartedAt: s.refreshStartedAt });
      return this.failed("refused");
    }
    if (got.scopes && !got.scopes.includes(PLAN_USE_SCOPE)) {
      void revoke(this.endpoints, { clientId: s.clientId, refresh: got.refresh ?? s.refresh }, this.timeoutMs);
      return this.lapse("permission");
    }
    const saved = this.keep({
      ...s,
      access: { token: got.access, expiresAt: got.expiresAt },
      refresh: got.refresh ?? s.refresh,
      earliestRefreshAt: got.earliestRefreshAt,
      refreshedAt: this.now(),
      refreshStartedAt: null,
    });
    if (!saved) return this.failed("disk");
    this.settled();
    this.report();
  }

  private settled() {
    this.trouble = null;
    this.failures = 0;
    this.nextTryAt = 0;
  }
  /** The login is kept; the next try waits 1, 2, 4 … minutes, an hour at most. */
  private failed(why: ChatgptReason) {
    this.nextTryAt = this.now() + Math.min(LONGEST_WAIT, MINUTE * 2 ** this.failures);
    this.failures = Math.min(this.failures + 1, 10);
    this.trouble = why;
    this.report();
  }
  private lapse(why: ChatgptReason) {
    this.keep({ ...this.s, ...NO_LOGIN, state: "sign_in_again", reason: why });
    this.settled();
    this.report();
  }

  /** Once a day, so a plan nobody uses for a month is still signed in; at once when an earlier renewal's answer was lost. */
  private due(): boolean {
    const s = this.s;
    if (!s.refresh || this.now() < this.nextTryAt) return false;
    if (s.refreshStartedAt !== null) return true;
    return this.now() >= (s.refreshedAt ?? 0) + DAY && this.now() >= (s.earliestRefreshAt ?? 0);
  }

  async tick() {
    if (this.dirty) {
      await this.inTurn(() => {
        if (!this.dirty || !this.keep(this.s)) return;
        if (this.trouble !== "disk") return;
        this.settled();
        this.report();
      });
    }
    if (!this.dirty && this.due()) await this.renew();
  }

  startTimer() {
    // Only a runner that was signed in to has something to say, so an older server never gets a message it doesn't know.
    if (existsSync(this.file) || this.dirty) this.report();
    const tick = () => void this.tick().catch((err) => this.opts.log?.(`ChatGPT sign-in: a renewal failed inside the runner (${err instanceof Error ? err.name : "error"})`));
    tick();
    this.timer = setInterval(tick, MINUTE);
    this.timer.unref?.();
  }
  stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** "Check now": a real renewal when OpenAI allows one, else the last answer. */
  async check(): Promise<ChatgptReading> {
    const s = this.s;
    const now = this.now();
    if (s.refresh && now >= (s.earliestRefreshAt ?? 0) && now - (s.refreshedAt ?? 0) >= MINUTE) await this.renew();
    else this.report();
    return this.reading();
  }

  // --- letting go of it ---

  /**
   * Disconnect: off this disk first, then ended at OpenAI, so a crash in between leaves nothing here. `told` is false when OpenAI
   * didn't confirm, and the owner then removes Boss Man in ChatGPT's own settings. Null: there was no login to end.
   */
  signOut(): Promise<{ told: boolean | null; reading: ChatgptReading }> {
    return this.inTurn(async () => {
      const { refresh, clientId } = this.s;
      this.pending = null;
      this.remove(null);
      const told = refresh && clientId ? await revoke(this.endpoints, { clientId, refresh }, this.timeoutMs) : null;
      this.report();
      return { told, reading: this.reading() };
    });
  }

  /**
   * Before anything works outside the fence, where it could read this folder. Throws when the login can't be taken off the disk, and
   * then the caller must not start that work.
   */
  removeForUnfenced(): Promise<void> {
    if (!this.held()) return Promise.resolve();
    return this.inTurn(() => {
      const { refresh, clientId, access } = this.s;
      if (!refresh && !access && !this.dirty) return;
      this.remove(this.opts.fence === "unavailable" ? "no_fence" : "fence_off");
      if (refresh && clientId) void revoke(this.endpoints, { clientId, refresh }, this.timeoutMs);
      this.report();
    });
  }

  private remove(reason: ChatgptReason | null) {
    // The registration and the account's id stay, so the next sign-in is the same Boss Man and the same account.
    const s: Saved = { ...this.s, ...NO_LOGIN, email: null, state: "signed_out", reason, ownerSignedOut: true };
    try {
      this.save(s);
    } catch {
      // A full disk can't take the new file, but it can still lose the old one.
      try {
        rmSync(this.file, { force: true });
        this.sweep();
      } catch {
        throw new ChatgptSigninError("not_removed");
      }
      this.s = s;
      this.dirty = false;
    }
    this.settled();
  }
}

function writeFlushed(file: string, text: string) {
  const fd = openSync(file, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const sameText = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

type Callback = { code: string; clientId: string | null; scopes: string[] | null; error: null } | { error: string };

/** Reads the pasted address; it must be this sign-in's own callback. The answer names what is wrong, never what was pasted. */
export function readCallback(address: string, want: { port: number; state: string }, issuer: string): Callback | ChatgptError {
  const text = address.trim();
  if (text.length > CHATGPT_CALLBACK_MAX) return "not_the_address";
  let url: URL;
  try {
    // Some browsers leave out "http://" when the address is copied.
    url = new URL(/^127\.0\.0\.1:/.test(text) ? `http://${text}` : text);
  } catch {
    return "not_the_address";
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== CALLBACK_PATH || url.username || url.password) return "not_the_address";
  const one = (k: string) => {
    const all = url.searchParams.getAll(k);
    return all.length === 1 && all[0] ? all[0] : null;
  };
  for (const k of ["code", "state", "client_id", "iss", "error", "scope"]) if (url.searchParams.getAll(k).length > 1) return "not_the_address";
  const state = one("state");
  if (!state) return "not_the_address";
  if (url.port !== String(want.port) || !sameText(state, want.state)) return "other_link";
  if (url.searchParams.has("iss") && one("iss") !== issuer) return "not_the_address";
  const error = one("error");
  if (error) return { error };
  const code = one("code");
  if (!code) return "not_the_address";
  return { code, clientId: one("client_id"), scopes: one("scope")?.split(/\s+/) ?? null, error: null };
}
