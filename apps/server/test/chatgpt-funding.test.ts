// BOS-4885: signing in with ChatGPT from Settings → Funding, end to end: the owner's request, the server, the runner's own sign-in
// (the real class on a real folder) and a stand-in for OpenAI's sign-in server. The server may know a state, a reason and an email;
// every token, code and PKCE secret the stand-in ever made must stay out of its tables, its answers and its log.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { CHATGPT_BLOCKED_WORDS, CHATGPT_ERRORS, CHATGPT_LOST, CHATGPT_REASON_WORDS, CHATGPT_SIGNIN_FEATURE, RunnerCommand, type ChatgptRunner, type RunnerEvent } from "@boss-man/shared";
import { ChatgptSignin, SessionManager } from "@boss-man/runner";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runners } from "../src/db/schema.js";
import { standInOpenAi } from "../../runner/test/stand-in-openai.js";

const DAY = 86_400_000;
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.stop();
  ctx = undefined;
});

async function setup() {
  let skew = 0;
  const now = () => Date.now() + skew;
  const openai = await standInOpenAi({ now });
  const { db, close } = await openPglite();
  const logged: string[] = [];
  const stream = new Writable({ write: (chunk, _enc, cb) => (logged.push(String(chunk)), cb()) });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws", logger: { level: "trace", stream } });
  const answers: string[] = [];
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
    const r = await built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    answers.push(r.body);
    return r;
  };
  const folders: string[] = [];

  /** A company with its own runner, whose ChatGPT sign-in is the real one on its own kept folder. */
  const company = async (name: string) => {
    const { company: c } = (await req("POST", "/api/companies", { name })).json() as { company: { id: string } };
    const { runnerId } = (await req("POST", `/api/companies/${c.id}/runner`)).json() as { runnerId: string };
    const root = mkdtempSync(path.join(tmpdir(), "bm-chatgpt-funding-"));
    folders.push(root);
    const row = async () => (await db.select().from(runners).where(eq(runners.id, runnerId)))[0]!;
    const sent: RunnerCommand[] = [];
    const events: RunnerEvent[] = [];
    let seq = 0;
    let boots = 0;
    let chain: Promise<unknown> = Promise.resolve();
    let disconnect: (() => void) | null = null;
    const self = {
      id: c.id,
      runnerId,
      /** What this runner was asked about ChatGPT; other commands are none of this file's business. */
      asked: () => sent.filter((s) => s.type.startsWith("chatgpt.")),
      events,
      login: path.join(root, "login.json"),
      row,
      chatgpt: null as unknown as ChatgptSignin,
      /** Every message the runner has sent so far is stored, with its card. */
      settled: () => chain,
      ingest: (event: RunnerEvent) => (chain = chain.then(async () => built.runners.ingest(await row(), { seq: ++seq, at: new Date().toISOString(), event }))),
      /** The runner's process starts (again) on the same folder and connects. */
      async boot(o: { features?: string[]; fence?: "full" | "unavailable" } = {}) {
        self.away();
        self.chatgpt = new ChatgptSignin({
          root,
          fence: o.fence ?? "full",
          now,
          endpoints: openai.endpoints,
          emit: (r) => {
            events.push(r);
            void self.ingest(r);
          },
          log: (m) => logged.push(m),
        });
        const sessions = new SessionManager({
          emit: () => {},
          resolveEnv: async () => ({}),
          mcpUrl: "http://127.0.0.1:1/mcp",
          chatgpt: self.chatgpt,
          reply: (requestId, r) => {
            answers.push(JSON.stringify(r));
            built.runners.resolveReply({ requestId, ...r } as never);
          },
        });
        await built.runners.bootSeen(await row(), `boot-${++boots}`);
        disconnect = built.runners.connect(
          runnerId,
          (command) => {
            sent.push(command);
            if (command.type.startsWith("chatgpt.")) sessions.handle(RunnerCommand.parse(command));
            return true;
          },
          o.features ?? [CHATGPT_SIGNIN_FEATURE],
        );
        self.chatgpt.startTimer();
        await chain;
      },
      away() {
        self.chatgpt?.stopTimer();
        disconnect?.();
        disconnect = null;
      },
      cards: () => db.select().from(decisions).where(sql`${decisions.question} like '%no longer signed in with ChatGPT%' and ${decisions.companyId} = ${c.id}`),
    };
    await self.boot();
    return self;
  };
  const app = await company("App Co");
  const account = async (name = "ChatGPT Plus") => ((await req("POST", "/api/funding-sources", { name, kind: "subscription", provider: "openai" })).json() as { id: string }).id;
  const at = (id: string, what = "") => `/api/funding-sources/${id}/chatgpt${what}`;
  const start = (id: string, companyId = app.id, extra: object = {}) => req("POST", at(id, "/signin"), { companyId, unattendedConsent: true, ...extra });
  const paste = (id: string, address: string, companyId = app.id) => req("POST", at(id, "/callback"), { companyId, address });
  /** The whole sign-in as the owner does it: the link, OpenAI's page, and the address pasted back. */
  const signIn = async (id: string, co = app, who = "owner") => {
    const s = await start(id, co.id);
    expect(s.statusCode, s.body).toBe(200);
    const done = await paste(id, openai.approve((s.json() as { url: string }).url, who), co.id);
    await co.settled();
    return done;
  };
  const card = async (id: string, companyId = app.id) => ((await req("GET", at(id))).json() as { runners: ChatgptRunner[] }).runners.find((r) => r.companyId === companyId)!;
  /** Everything the server ever stored, answered or logged. */
  const everything = async () => {
    const tables = (await db.execute(sql`select table_name from information_schema.tables where table_schema = 'public'`)) as unknown as { rows: Array<{ table_name: string }> };
    const said: Array<[string, string]> = [
      ["the answers", answers.join("\n")],
      ["the log", logged.join("\n")],
      ["the runner's messages", JSON.stringify(app.events)],
    ];
    for (const { table_name } of tables.rows) said.push([table_name, JSON.stringify(((await db.execute(sql.raw(`select * from "${table_name}"`))) as unknown as { rows: unknown[] }).rows)]);
    return said;
  };
  /** OpenAI ends the login by itself, and the runner finds out at its next daily renewal. */
  const lapse = async (co = app) => {
    openai.endAll();
    skew += 2 * DAY;
    await co.chatgpt.tick();
    await co.settled();
  };
  const stop = async () => {
    app.away();
    await built.app.close();
    await close();
    await openai.close();
    for (const f of folders) rmSync(f, { recursive: true, force: true });
  };
  return { ...built, db, openai, req, company, app, account, at, start, paste, signIn, card, everything, lapse, stop, logged };
}
const gone = (c: NonNullable<typeof ctx>, id: string) =>
  vi.waitFor(async () => expect((await c.db.select().from(decisions).where(eq(decisions.id, id)))[0]!.status).not.toBe("open"), { timeout: 20_000, interval: 50 });

describe("signing in with ChatGPT", () => {
  it("works by pasted address alone, and no token, code or key reaches a table, an answer, a message or the log", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    expect(await c.card(id)).toMatchObject({ companyName: "App Co", state: "signed_out", email: null, blocked: null, otherAccount: null });
    const done = await c.signIn(id);
    expect(done.json()).toEqual({ email: "owner@example.com" });
    expect(await c.card(id)).toMatchObject({ state: "signed_in", words: null, email: "owner@example.com", consentAt: expect.any(String), renewedAt: expect.any(String) });

    // A refused address, a check, a renewal, a lapse and a Disconnect leave their own traces: none may hold a secret either.
    const again = c.openai.approve(((await c.start(id)).json() as { url: string }).url);
    c.openai.mode = { error: "invalid_grant" };
    expect((await c.paste(id, again)).json().message).toBe(CHATGPT_ERRORS.code_refused);
    c.openai.mode = "ok";
    expect((await c.req("POST", c.at(id, "/check"), { companyId: c.app.id })).json()).toEqual({ ok: true });
    await c.lapse();
    await c.signIn(id);
    expect((await c.req("POST", c.at(id, "/signout"), { companyId: c.app.id })).json()).toEqual({ told: true });

    expect(c.openai.secrets.size).toBeGreaterThan(8);
    for (const [where, text] of await c.everything()) for (const secret of c.openai.secrets) expect(text.includes(secret), `${where} holds a ${secret.split("_")[0]}`).toBe(false);
    // The walk sees what the server does keep, so an empty walk can't pass.
    expect((await c.everything()).some(([where, text]) => where === "activity" && text.includes("signed in with ChatGPT for ChatGPT Plus"))).toBe(true);
  });

  it("starts nothing without the owner's yes to unattended runs", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    for (const extra of [{ unattendedConsent: false }, { unattendedConsent: undefined }]) {
      const r = await c.start(id, c.app.id, extra);
      expect(r.statusCode).toBe(400);
      expect(r.json().message).toMatch(/tick the box/);
    }
    expect(c.app.asked()).toEqual([]);
    expect(existsSync(c.app.login)).toBe(false);
  });

  it("never repeats a bad address, and passes on only the runner's own sentences", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    await c.start(id);
    for (const address of ["", "x".repeat(9000), 7]) {
      const r = await c.req("POST", c.at(id, "/callback"), { companyId: c.app.id, address });
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({ error: "chatgpt_signin", message: CHATGPT_ERRORS.not_the_address });
    }
    const wrong = await c.paste(id, "http://127.0.0.1:1/auth/callback?code=made-up-code&state=other");
    expect(wrong.statusCode).toBe(502);
    expect(wrong.body).not.toContain("made-up-code");
    expect(Object.values(CHATGPT_ERRORS)).toContain(wrong.json().message);
    // An error the server doesn't know could hold anything.
    c.app.away();
    c.runners.connect(c.app.runnerId, (cmd) => (queueMicrotask(() => c.runners.resolveReply({ requestId: (cmd as { requestId: string }).requestId, ok: false, error: "odd fault with made-up-code in it" })), true), [CHATGPT_SIGNIN_FEATURE]);
    expect((await c.start(id)).json().message).toBe("The runner couldn't do that. Try again.");
  });

  it("is for an OpenAI subscription only", async () => {
    const c = (ctx = await setup());
    const claude = ((await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string }).id;
    const key = ((await c.req("POST", "/api/funding-sources", { name: "OpenAI key", kind: "api_payg", provider: "openai" })).json() as { id: string }).id;
    for (const id of [claude, key]) {
      expect((await c.req("GET", c.at(id))).json()).toEqual({ runners: [] });
      expect((await c.start(id)).statusCode).toBe(400);
    }
    expect(c.app.asked()).toEqual([]);
  });
});

describe("a runner that can't keep a sign-in safe, or can't sign in", () => {
  it("with the owner's fence set to Off nothing starts, and a sign-in under way doesn't finish; Disconnect still works", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    const address = c.openai.approve(((await c.start(id)).json() as { url: string }).url);
    await c.runners.recordSandbox(c.app.runnerId, { landlockAbi: 6, errno: null, level: "full", missing: [], userns: false, probe: true, platform: { kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux" } }, new Date());
    expect((await c.req("PATCH", `/api/companies/${c.app.id}`, { fenceMode: "off" })).statusCode).toBe(200);
    for (const r of [await c.paste(id, address), await c.start(id)]) {
      expect(r.statusCode).toBe(409);
      expect(r.json().message).toBe(CHATGPT_BLOCKED_WORDS.fence_off);
    }
    expect((await c.card(id)).blocked).toBe("fence_off");
    expect(existsSync(c.app.login) && readFileSync(c.app.login, "utf8").includes("refresh_")).toBe(false);

    await c.req("PATCH", `/api/companies/${c.app.id}`, { fenceMode: "watch" });
    await c.signIn(id);
    await c.req("PATCH", `/api/companies/${c.app.id}`, { fenceMode: "off" });
    expect((await c.req("POST", c.at(id, "/signout"), { companyId: c.app.id })).json()).toEqual({ told: true });
    expect(c.openai.liveLogins()).toEqual([]);
  });

  it("refuses with its own reason when the computer can't fence, the runner is too old, or it is offline", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    const refused = async (why: keyof typeof CHATGPT_BLOCKED_WORDS) => {
      const before = c.app.asked().length;
      const r = await c.start(id);
      expect([r.statusCode, r.json().message]).toEqual([409, CHATGPT_BLOCKED_WORDS[why]]);
      expect((await c.card(id)).blocked).toBe(why);
      expect(c.app.asked()).toHaveLength(before);
    };
    await c.db.update(runners).set({ sandbox: { landlockAbi: 0, errno: "ENOSYS", level: "unavailable", missing: [], userns: false, probe: null } }).where(eq(runners.id, c.app.runnerId));
    await refused("no_fence");
    // The runner says the same by itself, for a server that hasn't had its report yet.
    await c.db.update(runners).set({ sandbox: null }).where(eq(runners.id, c.app.runnerId));
    await c.app.boot({ fence: "unavailable" });
    const own = await c.start(id);
    expect([own.statusCode, own.json().message]).toEqual([502, CHATGPT_ERRORS.no_fence]);
    await c.app.boot({ features: [] });
    await refused("old_runner");
    c.app.away();
    await refused("offline");
  });
});

describe("one sign-in per runner", () => {
  it("each company's runner has its own, and another account can't take it over", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    const shop = await c.company("Shop Co");
    await c.signIn(id);
    expect(await c.card(id, shop.id)).toMatchObject({ state: "signed_out" });
    await c.signIn(id, shop, "second");
    expect([(await c.card(id)).email, (await c.card(id, shop.id)).email]).toEqual(["owner@example.com", "second@example.com"]);

    const other = await c.account("Work ChatGPT");
    expect(await c.card(other)).toMatchObject({ state: "signed_out", email: null, otherAccount: "ChatGPT Plus" });
    const r = await c.start(other);
    expect([r.statusCode, r.json().message]).toEqual([409, "App Co's runner is already signed in with ChatGPT for ChatGPT Plus. Press Disconnect on that account first."]);
    for (const what of ["/signout", "/check"]) expect((await c.req("POST", c.at(other, what), { companyId: c.app.id })).statusCode).toBe(409);
    expect(await c.card(id)).toMatchObject({ state: "signed_in" });

    await c.req("POST", c.at(id, "/signout"), { companyId: c.app.id });
    await c.signIn(other);
    expect(await c.card(id)).toMatchObject({ state: "signed_out", otherAccount: "Work ChatGPT" });
    expect(await c.card(id, shop.id)).toMatchObject({ state: "signed_in", otherAccount: null });
    shop.away();
  });

  it("an account that is signed in can't be made another kind or provider", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    await c.signIn(id);
    for (const change of [{ provider: "anthropic" }, { kind: "api_payg" }]) {
      const r = await c.req("PATCH", `/api/funding-sources/${id}`, change);
      expect([r.statusCode, r.json().message]).toEqual([409, "This account is signed in with ChatGPT. Press Disconnect on its card first."]);
    }
    expect((await c.req("PATCH", `/api/funding-sources/${id}`, { name: "My ChatGPT" })).statusCode).toBe(200);
    await c.req("POST", c.at(id, "/signout"), { companyId: c.app.id });
    expect((await c.req("PATCH", `/api/funding-sources/${id}`, { provider: "anthropic" })).statusCode).toBe(200);
  });
});

describe("a sign-in that stops by itself", () => {
  it("asks the owner once, closes by itself once signed in again, and asks again the next time", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    await c.signIn(id);
    await c.lapse();
    await c.app.boot();
    const [first, ...more] = await c.app.cards();
    expect(more).toEqual([]);
    expect(first).toMatchObject({ status: "open", tier: "owner" });
    expect(first!.question).toContain(CHATGPT_REASON_WORDS.expired);
    expect(first!.question).toContain("Settings → Funding and press Continue with ChatGPT on the ChatGPT Plus card");
    expect(await c.card(id)).toMatchObject({ state: "sign_in_again", words: CHATGPT_REASON_WORDS.expired, email: "owner@example.com" });
    await c.signIn(id);
    await gone(c, first!.id);
    await c.lapse();
    await vi.waitFor(async () => expect((await c.app.cards()).filter((d) => d.status === "open")).toHaveLength(1), { timeout: 20_000, interval: 50 });
    // Disconnect settles it as well: there is nothing left to sign in again.
    const open = (await c.app.cards()).find((d) => d.status === "open")!;
    expect(open.id).not.toBe(first!.id);
    await c.req("POST", c.at(id, "/signout"), { companyId: c.app.id });
    await gone(c, open.id);
    expect(await c.card(id)).toMatchObject({ state: "signed_out", words: null, email: null });
  });

  it("raises no card when the owner disconnects, or when the runner gives it up because the fence is off", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    await c.signIn(id);
    await c.req("POST", c.at(id, "/signout"), { companyId: c.app.id });
    await c.app.boot();
    await c.signIn(id);
    await c.app.chatgpt.removeForUnfenced();
    await c.app.settled();
    expect(await c.card(id)).toMatchObject({ state: "signed_out", words: CHATGPT_REASON_WORDS.fence_off });
    await c.app.boot();
    expect(await c.app.cards()).toEqual([]);
  });

  it("survives a restart and a new image on the same folder without a word, and finds out when the folder was lost", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    await c.signIn(id);
    await c.app.boot();
    await vi.waitFor(async () => expect(await c.card(id)).toMatchObject({ state: "signed_in", email: "owner@example.com" }));
    expect(await c.app.cards()).toEqual([]);

    c.app.away();
    rmSync(c.app.login);
    await c.app.boot();
    await vi.waitFor(async () => expect(await c.card(id)).toMatchObject({ state: "sign_in_again", words: CHATGPT_LOST }), { timeout: 20_000, interval: 50 });
    await vi.waitFor(async () => expect(await c.app.cards()).toHaveLength(1), { timeout: 20_000, interval: 50 });
    expect((await c.app.cards())[0]!.question).toContain(CHATGPT_LOST);
    // The empty runner's later answers don't hide it, and don't ask twice.
    await c.req("POST", c.at(id, "/check"), { companyId: c.app.id });
    await c.app.settled();
    expect(await c.card(id)).toMatchObject({ state: "sign_in_again", words: CHATGPT_LOST });
    expect(await c.app.cards()).toHaveLength(1);
    await c.signIn(id);
    await gone(c, (await c.app.cards())[0]!.id);
  });
});

describe("deleting the account", () => {
  it("takes the sign-in off a connected runner and ends it at OpenAI", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    await c.signIn(id);
    const r = await c.req("DELETE", `/api/funding-sources/${id}`);
    expect(r.json().chatgptSignOut).toEqual({ signedOut: 1, later: 0, message: null });
    expect(c.openai.liveLogins()).toEqual([]);
    expect(readFileSync(c.app.login, "utf8")).not.toContain("refresh_");
  });

  it("takes it off a runner that was offline as soon as it connects, and closes an open card", async () => {
    const c = (ctx = await setup());
    const id = await c.account();
    await c.signIn(id);
    c.app.away();
    const r = await c.req("DELETE", `/api/funding-sources/${id}`);
    expect(r.json().chatgptSignOut).toMatchObject({ signedOut: 0, later: 1, message: expect.stringContaining("removes it by itself when that runner connects again") });
    expect(c.openai.liveLogins()).toHaveLength(1);
    await c.app.boot();
    await vi.waitFor(() => expect(c.openai.liveLogins()).toEqual([]), { timeout: 20_000, interval: 50 });
    await vi.waitFor(async () => expect((await c.app.row()).chatgptSignin).toMatchObject({ state: "signed_out" }), { timeout: 20_000, interval: 50 });
    expect(await c.app.cards()).toEqual([]);

    // A database restored from before the first sign-in knows neither the sign-in nor its account; the runner still holds the login.
    const third = await c.account("Third");
    await c.signIn(third);
    c.app.away();
    await c.db.update(runners).set({ chatgptSignin: null, chatgptFundingSourceId: null }).where(eq(runners.id, c.app.runnerId));
    await c.app.boot();
    await c.app.settled();
    expect((await c.app.row()).chatgptSignin).toMatchObject({ state: "signed_in" });
    // No card claims it, and the next connection ends it.
    expect(await c.card(third)).toMatchObject({ state: "signed_out", email: null });
    await c.app.boot();
    await vi.waitFor(() => expect(c.openai.liveLogins()).toEqual([]), { timeout: 20_000, interval: 50 });
    await vi.waitFor(async () => expect((await c.app.row()).chatgptSignin).toMatchObject({ state: "signed_out" }), { timeout: 20_000, interval: 50 });

    const second = await c.account("Second");
    await c.signIn(second);
    await c.lapse();
    const [open] = await c.app.cards();
    await c.req("DELETE", `/api/funding-sources/${second}`);
    await gone(c, open!.id);
  });
});
