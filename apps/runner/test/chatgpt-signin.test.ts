// BOS-4885: the ChatGPT sign-in on the runner, against a stand-in for OpenAI (stand-in-openai.ts). No real login is used.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHATGPT_ERRORS, ChatgptReading } from "@boss-man/shared";
import { OPENAI_ENDPOINTS, readEarliestRefresh } from "../src/chatgpt-openai.js";
import { ChatgptSignin, ChatgptSigninError, type ChatgptSigninOpts } from "../src/chatgpt-signin.js";
import { standInOpenAi, type StandInOpenAi } from "./stand-in-openai.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let root: string;
let clock: number;
let openai: StandInOpenAi;
let readings: ChatgptReading[];
let logs: string[];
beforeEach(async () => {
  root = path.join(mkdtempSync(path.join(tmpdir(), "chatgpt-test-")), "chatgpt");
  clock = Date.now();
  openai = await standInOpenAi({ now: () => clock });
  readings = [];
  logs = [];
});
afterEach(async () => {
  await openai.close();
  rmSync(path.dirname(root), { recursive: true, force: true });
});

/** A runner that has just started on this folder: a second one is a restart, or a new image with the same volume. */
const runner = (extra: Partial<ChatgptSigninOpts> = {}) =>
  new ChatgptSignin({ root, fence: "full", emit: (r) => readings.push(r), log: (m) => logs.push(m), endpoints: openai.endpoints, now: () => clock, ...extra });
const signedIn = async (extra: Partial<ChatgptSigninOpts> = {}) => {
  const c = runner(extra);
  await c.finish(openai.approve((await c.start()).url));
  return c;
};
const code = (work: Promise<unknown>) => work.then(() => "no error", (e) => (e instanceof ChatgptSigninError ? e.code : `another error: ${String(e)}`));
const file = () => readFileSync(path.join(root, "login.json"), "utf8");
const inFolder = () => (existsSync(root) ? readdirSync(root).map((f) => readFileSync(path.join(root, f), "utf8")).join("\n") : "");
const holdsToken = (text: string) => [...openai.secrets].some((s) => text.includes(s));

describe("signing in with a pasted address", () => {
  it("goes from the link to a working token with nothing listening on the runner, and asks OpenAI for exactly what its pages say", async () => {
    const c = runner();
    const { url, expiresAt } = await c.start();
    const q = new URL(url).searchParams;
    expect(Object.fromEntries([...q].filter(([k]) => !["state", "nonce", "code_challenge", "ext_agent_host_id", "redirect_uri"].includes(k)))).toEqual({
      client_id: "dynamic_agent_client",
      agent_name_hint: "Boss Man",
      response_type: "code",
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      resource: "https://api.openai.com/v1",
      code_challenge_method: "S256",
    });
    expect(q.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(q.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d{5}\/auth\/callback$/);
    expect(Date.parse(expiresAt)).toBe(clock + 15 * MINUTE);
    // Nothing answers on that address: the owner's browser shows an error page, and only the address is used.
    await expect(fetch(q.get("redirect_uri")!)).rejects.toThrow();

    const reading = await c.finish(openai.approve(url));
    expect(reading).toEqual({ type: "runner.chatgpt", state: "signed_in", reason: null, email: "owner@example.com", consentAt: new Date(clock).toISOString(), renewedAt: new Date(clock).toISOString(), readAt: new Date(clock).toISOString() });
    expect(readings).toEqual([reading]);
    const token = await c.accessToken();
    expect(token).toMatchObject({ ok: true, expiresAt: clock + 60 * MINUTE });
  });

  it("only ever talks to OpenAI unless a test says otherwise", () => {
    expect(OPENAI_ENDPOINTS).toEqual({
      issuer: "https://auth.openai.com",
      authorize: "https://auth.openai.com/api/accounts/authorize",
      token: "https://auth.openai.com/api/accounts/oauth/token",
      revoke: "https://auth.openai.com/api/accounts/oauth/revoke",
      jwks: "https://auth.openai.com/.well-known/jwks.json",
    });
    const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const built = source.slice(source.indexOf("new ChatgptSignin("), source.indexOf("workspaces.removeSavedLogin"));
    expect(built).toContain('path.join(dataDir, "chatgpt")');
    expect(built).not.toContain("endpoints");
  });

  it("takes the address with spaces round it or without http://", async () => {
    for (const change of [(a: string) => `  ${a}\n`, (a: string) => a.replace("http://", "")]) {
      const c = runner();
      const back = openai.approve((await c.start()).url);
      expect((await c.finish(change(back))).state).toBe("signed_in");
      await c.signOut();
    }
  });

  it("says in plain words what is wrong with another address, keeps the link waiting, and never repeats what was pasted", async () => {
    const c = runner();
    const { url } = await c.start();
    const good = openai.approve(url);
    const port = new URL(good).port;
    const wrong: Array<[string, string, string]> = [
      ["not an address", "hello there", "not_the_address"],
      ["another host", good.replace("127.0.0.1", "example.com"), "not_the_address"],
      ["localhost", good.replace("127.0.0.1", "localhost"), "not_the_address"],
      ["https", good.replace("http://", "https://"), "not_the_address"],
      ["another path", good.replace("/auth/callback", "/auth/other"), "not_the_address"],
      ["a name in front of the host", good.replace("127.0.0.1", "me@127.0.0.1"), "not_the_address"],
      ["another port", good.replace(`:${port}`, `:${port === "50000" ? 50001 : 50000}`), "other_link"],
      ["another state", good.replace(/state=[^&]+/, "state=other"), "other_link"],
      ["no state", good.replace(/&state=[^&]+/, ""), "not_the_address"],
      ["no code", good.replace(/code=[^&]+&/, ""), "not_the_address"],
      ["two codes", `${good}&code=second`, "not_the_address"],
      ["another issuer", `${good}&iss=https%3A%2F%2Fexample.com`, "not_the_address"],
      ["OpenAI's own link", url, "not_the_address"],
    ];
    for (const [name, address, want] of wrong) expect([name, await code(c.finish(address))]).toEqual([name, want]);
    expect(openai.requests).toEqual([]);
    expect((await c.finish(`${good}&iss=${encodeURIComponent(openai.endpoints.issuer)}`)).state).toBe("signed_in");
    expect(holdsToken(logs.join("\n"))).toBe(false);
  });

  it("a link works once, for 15 minutes, and a newer one replaces it", async () => {
    const c = runner();
    expect(await code(c.finish("http://127.0.0.1:50000/auth/callback?code=x&state=y"))).toBe("not_started");
    const first = openai.approve((await c.start()).url);
    const second = openai.approve((await c.start()).url);
    expect(await code(c.finish(first))).toBe("other_link");
    clock += 15 * MINUTE;
    expect(await code(c.finish(second))).toBe("link_expired");
    expect(await code(c.finish(second))).toBe("not_started");
    const third = openai.approve((await c.start()).url);
    await c.finish(third);
    expect(await code(c.finish(third))).toBe("not_started");
  });

  it("a no on OpenAI's page saves nothing, and the next link asks again", async () => {
    const c = runner();
    expect(await code(c.finish(openai.decline((await c.start()).url)))).toBe("declined");
    const again = (await c.start()).url;
    expect(new URL(again).searchParams.get("prompt")).toBe("consent");
    expect(await code(c.finish(openai.decline(again, "server_error")))).toBe("openai_said_no");
    expect(c.reading().state).toBe("signed_out");
    // An answer to another link can't end this one.
    const { url } = await c.start();
    expect(await code(c.finish(openai.decline(url).replace(/state=.*/, "state=other")))).toBe("other_link");
    await c.finish(openai.approve(url));
    expect(new URL((await c.start()).url).searchParams.has("prompt")).toBe(false);
  });

  it("refuses a login without the permission to use the plan, and ends it at OpenAI", async () => {
    openai.scope = "openid profile email offline_access";
    const c = runner();
    expect(await code(c.finish(openai.approve((await c.start()).url)))).toBe("no_permission");
    expect(holdsToken(inFolder())).toBe(false);
    await expect.poll(() => openai.liveLogins()).toEqual([]);
  });

  it.each([
    ["signed with another key", "signature"],
    ["not signed", "alg"],
    ["from another issuer", { iss: "https://example.com" }],
    ["for another app", { aud: "someone-else" }],
    ["for several apps, not naming this one as the user", { aud: ["someone-else", "x"], azp: "x" }],
    ["for another sign-in", { nonce: "other" }],
    ["too old", { exp: 1 }],
    ["with no account", { sub: "" }],
  ] as Array<[string, NonNullable<StandInOpenAi["forge"]>]>)("refuses an ID token %s, and ends that login", async (_name, forge) => {
    openai.forge = forge;
    const c = runner();
    expect(await code(c.finish(openai.approve((await c.start()).url)))).toBe("bad_answer");
    expect(holdsToken(inFolder())).toBe(false);
    await expect.poll(() => openai.liveLogins()).toEqual([]);
  });

  it("needs OpenAI's own id for Boss Man on a first registration", async () => {
    const c = runner();
    for (const clientId of [null, "dynamic_agent_client", "a b"]) expect(await code(c.finish(openai.approve((await c.start()).url, "owner", { clientId })))).toBe("not_registered");
    expect(openai.requests).toEqual([]);
  });

  it("keeps the pasted address good when OpenAI can't be reached before the code is used", async () => {
    const c = runner();
    const back = openai.approve((await c.start()).url);
    openai.jwksDown = true;
    expect(await code(c.finish(back))).toBe("unreachable");
    openai.jwksDown = false;
    expect((await c.finish(back)).state).toBe("signed_in");
    // The answer to the code itself got lost: the code is spent, so the owner is told to take a new link.
    const second = openai.approve((await c.start()).url);
    openai.mode = "lost";
    expect(await code(c.finish(second))).toBe("unreachable");
    openai.mode = "ok";
    expect(await code(c.finish(second))).toBe("code_refused");
    // The login from before is still there.
    expect(c.reading().state).toBe("signed_in");
  });

  it("signs in again as the same Boss Man and only as the same account; another account needs its own button", async () => {
    const c = await signedIn();
    const first = JSON.parse(file()) as { clientId: string; hostId: string };
    const { url } = await c.start();
    const q = new URL(url).searchParams;
    expect(q.get("client_id")).toBe(first.clientId);
    expect(q.get("ext_agent_host_id")).toBe(first.hostId);
    expect(q.has("agent_name_hint")).toBe(false);
    expect(await code(c.finish(openai.approve(url, "somebody-else")))).toBe("other_account");
    expect(c.reading()).toMatchObject({ state: "signed_in", email: "owner@example.com" });
    // OpenAI may leave the id out this time, but not change it.
    expect(await code(c.finish(openai.approve((await c.start()).url, "owner", { clientId: "oaiapp_other" })))).toBe("not_registered");
    expect((await c.finish(openai.approve((await c.start()).url, "owner", { clientId: null }))).state).toBe("signed_in");

    const before = JSON.parse(file()) as { refresh: string };
    const fresh = await c.start({ freshAccount: true });
    expect(new URL(fresh.url).searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect((await c.finish(openai.approve(fresh.url, "somebody-else"))).email).toBe("somebody-else@example.com");
    // The first account's login is ended at OpenAI too.
    await expect.poll(() => openai.revocations()).toContain(before.refresh);
  });

  it("says a full disk before the owner goes off to OpenAI", async () => {
    const c = runner({ writeFile: () => { throw new Error("ENOSPC"); } });
    expect(await code(c.start())).toBe("disk");
  });
});

describe("where the login is kept", () => {
  it("one file only the runner's user can read, in a folder of its own", async () => {
    await signedIn();
    expect(readdirSync(root)).toEqual(["login.json"]);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(root, "login.json")).mode & 0o777).toBe(0o600);
  });

  it("no reading or log line holds a token, a code or a link, through sign-in, renewals, faults and Disconnect", async () => {
    const c = await signedIn();
    clock += 2 * DAY;
    await c.tick();
    for (const mode of ["down", "garbage", { error: "invalid_client", status: 401 }, { error: "invalid_scope" }] as const) {
      openai.mode = mode;
      clock += 2 * DAY;
      await c.tick();
      await c.check();
    }
    openai.mode = { error: "refresh_token_expired" };
    clock += 2 * DAY;
    await c.tick();
    openai.mode = "ok";
    await c.finish(openai.approve((await c.start()).url));
    await c.signOut();
    const said = JSON.stringify(readings) + logs.join("\n");
    expect(readings.length).toBeGreaterThan(8);
    expect(openai.secrets.size).toBeGreaterThan(8);
    expect(holdsToken(said)).toBe(false);
    expect(said).not.toContain("127.0.0.1");
    // The wire shape refuses any field it doesn't know, so none can be added by accident.
    for (const r of readings) expect(ChatgptReading.parse(r)).toEqual(r);
    expect(ChatgptReading.safeParse({ ...readings[0], refresh: "x" }).success).toBe(false);
  });

  it("is still signed in after a restart or a new image on the same volume, without asking OpenAI", async () => {
    const before = await (await signedIn()).accessToken();
    const asked = openai.requests.length;
    const c = runner();
    expect(await c.accessToken()).toEqual(before);
    expect(openai.requests.length).toBe(asked);
    c.startTimer();
    c.stopTimer();
    expect(readings.at(-1)).toMatchObject({ state: "signed_in", email: "owner@example.com" });
  });

  it("says nothing at start-up on a runner nobody ever signed in on", () => {
    const c = runner();
    c.startTimer();
    c.stopTimer();
    expect(readings).toEqual([]);
  });

  it("a file that can't be read becomes a plain 'sign in again', and nothing of it is left", async () => {
    await signedIn();
    writeFileSync(path.join(root, "login.json"), file().slice(0, -40));
    const c = runner();
    expect(c.reading()).toMatchObject({ state: "sign_in_again", reason: "damaged" });
    expect(holdsToken(inFolder())).toBe(false);
    expect((await c.finish(openai.approve((await c.start()).url))).state).toBe("signed_in");
  });

  it("a login saved by a newer version still works after going back, and nothing that version added outlives a Disconnect", async () => {
    await signedIn();
    writeFileSync(path.join(root, "login.json"), JSON.stringify({ ...(JSON.parse(file()) as object), addedLater: "kept-by-the-newer-version" }));
    const c = runner();
    expect(c.reading()).toMatchObject({ state: "signed_in", reason: null });
    expect(await c.accessToken()).toMatchObject({ ok: true });
    await c.signOut();
    expect(inFolder()).not.toContain("kept-by-the-newer-version");
  });

  it("clears away a half-written copy a crash left behind", async () => {
    await signedIn();
    writeFileSync(path.join(root, "login.json.0011.tmp"), file().slice(0, 300));
    runner();
    expect(readdirSync(root)).toEqual(["login.json"]);
  });
});

describe("renewing", () => {
  it("two callers at once make one request to OpenAI, and both get the new token", async () => {
    const c = await signedIn();
    const old = await c.accessToken();
    clock += 2 * 60 * MINUTE;
    let release!: () => void;
    openai.gate = new Promise((r) => (release = r));
    const both = Promise.all([c.accessToken(), c.accessToken(), c.check(), c.tick()]);
    await expect.poll(() => openai.refreshes()).toBe(1);
    release();
    const [a, b] = await both;
    expect(openai.refreshes()).toBe(1);
    expect(a).toMatchObject({ ok: true });
    expect(a).toEqual(b);
    expect(a).not.toEqual(old);
    // The used-up token is gone from the disk with the same write.
    expect(openai.liveLogins()).toEqual([(JSON.parse(file()) as { refresh: string }).refresh]);
  });

  it("stopped before the request went out: the next start renews with the saved token", async () => {
    await signedIn();
    const s = JSON.parse(file()) as object;
    writeFileSync(path.join(root, "login.json"), JSON.stringify({ ...s, refreshStartedAt: clock }));
    const c = runner();
    await c.tick();
    expect(openai.refreshes()).toBe(1);
    expect(c.reading()).toMatchObject({ state: "signed_in", reason: null });
    expect(JSON.parse(file())).toMatchObject({ refreshStartedAt: null });
  });

  it("the answer got lost: one more try, then a plain 'sign in again' and no token left behind", async () => {
    const c = await signedIn();
    clock += DAY;
    openai.mode = "lost";
    await c.tick();
    expect(c.reading()).toMatchObject({ state: "signed_in", reason: "unreachable" });
    // The runner restarts; OpenAI took the old token for used.
    openai.mode = "ok";
    const next = runner();
    await next.tick();
    expect(next.reading()).toMatchObject({ state: "sign_in_again", reason: "cut_off", email: "owner@example.com" });
    expect(await next.accessToken()).toEqual({ ok: false, error: CHATGPT_ERRORS.sign_in_again });
    expect(holdsToken(inFolder())).toBe(false);
    const asked = openai.requests.length;
    clock += 3 * DAY;
    await next.tick();
    expect(openai.requests.length).toBe(asked);
  });

  it("stopped after the answer but before it was saved: the same plain ending after the restart", async () => {
    const c = await signedIn();
    const before = file();
    clock += DAY;
    await c.tick();
    // The new token never reached the disk; the mark that a renewal had begun did.
    writeFileSync(path.join(root, "login.json"), JSON.stringify({ ...(JSON.parse(before) as object), refreshStartedAt: clock }));
    const next = runner();
    await next.tick();
    expect(next.reading()).toMatchObject({ state: "sign_in_again", reason: "cut_off" });
  });

  it("a disk that refuses stops the renewal before the old token is used", async () => {
    await signedIn();
    const saved = file();
    let full = true;
    const stuck = runner({
      writeFile: (f, t) => {
        if (full) throw new Error("ENOSPC");
        writeFileSync(f, t, { mode: 0o600 });
      },
    });
    clock += DAY;
    await stuck.tick();
    expect(openai.refreshes()).toBe(0);
    expect(file()).toBe(saved);
    expect(stuck.reading()).toMatchObject({ state: "signed_in", reason: "disk" });
    full = false;
    clock += 2 * MINUTE;
    await stuck.tick();
    expect(stuck.reading()).toMatchObject({ state: "signed_in", reason: null });
    expect(openai.refreshes()).toBe(1);
  });

  it("a disk that fills up during the renewal: the new token is kept in memory, still works, and is saved once there is room", async () => {
    await signedIn();
    let writes = 0;
    let full = true;
    const c = runner({
      writeFile: (f, t) => {
        if (full && ++writes > 1) throw new Error("ENOSPC");
        writeFileSync(f, t, { mode: 0o600 });
      },
    });
    clock += DAY;
    await c.tick();
    expect(c.reading()).toMatchObject({ state: "signed_in", reason: "disk" });
    expect(await c.accessToken()).toMatchObject({ ok: true });
    expect(openai.refreshes()).toBe(1);
    full = false;
    clock += MINUTE;
    await c.tick();
    expect(c.reading()).toMatchObject({ state: "signed_in", reason: null });
    expect((JSON.parse(file()) as { refresh: string }).refresh).toBe(openai.liveLogins()[0]);
    expect((await runner().accessToken()).ok).toBe(true);
  });

  it("an outage never costs the owner the sign-in: it waits longer each time and comes back by itself", async () => {
    const c = await signedIn();
    clock += DAY;
    openai.mode = "down";
    const tries: number[] = [];
    for (let m = 0; m < 5 * 60; m++) {
      const before = openai.refreshes();
      await c.tick();
      if (openai.refreshes() > before) tries.push(m);
      clock += MINUTE;
    }
    expect(tries).toEqual([0, 1, 3, 7, 15, 31, 63, 123, 183, 243]);
    expect(c.reading()).toMatchObject({ state: "signed_in", reason: "unreachable" });
    expect(await c.accessToken()).toEqual({ ok: false, error: CHATGPT_ERRORS.try_later });
    openai.mode = "ok";
    clock += 60 * MINUTE;
    await c.tick();
    expect(c.reading()).toMatchObject({ state: "signed_in", reason: null });
    expect(await c.accessToken()).toMatchObject({ ok: true });
  });

  it.each(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"])("OpenAI's final answer %s ends it in plain words", async (error) => {
    const c = await signedIn();
    clock += DAY;
    openai.mode = { error, status: 401 };
    await c.tick();
    expect(c.reading()).toMatchObject({ state: "sign_in_again", reason: "expired" });
    expect(holdsToken(inFolder())).toBe(false);
  });

  it("any other refusal keeps the login, since it says nothing about it", async () => {
    const c = await signedIn();
    for (const error of ["invalid_client", "invalid_target", "something_new"]) {
      clock += DAY;
      openai.mode = { error, status: 401 };
      await c.tick();
      expect(c.reading()).toMatchObject({ state: "signed_in", reason: "refused" });
    }
    openai.mode = "ok";
    clock += DAY;
    await c.tick();
    expect(c.reading()).toMatchObject({ state: "signed_in", reason: null });
  });

  it("ends it when OpenAI takes the permission to use the plan away", async () => {
    const c = await signedIn();
    openai.scope = "openid profile email offline_access";
    clock += DAY;
    await c.tick();
    expect(c.reading()).toMatchObject({ state: "sign_in_again", reason: "permission" });
    expect(holdsToken(inFolder())).toBe(false);
  });

  it("40 days with nobody using it, restarted every week: still signed in, one renewal a day, no step for the owner", async () => {
    let c = await signedIn();
    for (let day = 1; day <= 40; day++) {
      if (day % 7 === 0) c = runner();
      for (let quarter = 0; quarter < 4; quarter++) {
        clock += DAY / 4;
        await c.tick();
      }
    }
    expect(openai.refreshes()).toBe(40);
    expect(await c.accessToken()).toMatchObject({ ok: true });
    expect(new Set(readings.map((r) => r.state))).toEqual(new Set(["signed_in"]));
  });

  it("doesn't renew before the time OpenAI names, except when a token is needed", async () => {
    openai.earliestRefreshIn = 3 * 86_400;
    const c = await signedIn();
    clock += 2 * DAY;
    await c.tick();
    expect((await c.check()).state).toBe("signed_in");
    expect(openai.refreshes()).toBe(0);
    expect(await c.accessToken()).toMatchObject({ ok: true });
    expect(openai.refreshes()).toBe(1);
  });

  it("reads the time OpenAI names as seconds, milliseconds or a date, and ignores anything else", () => {
    const at = Math.floor(clock / 1000) * 1000;
    for (const v of [at, at / 1000, String(at / 1000), new Date(at).toISOString()]) expect(readEarliestRefresh(v)).toBe(at);
    for (const v of [undefined, null, "soon", -1, 0, {}, NaN]) expect(readEarliestRefresh(v)).toBeNull();
  });
});

describe("Disconnect", () => {
  it.each([[true], [false]])("leaves no token on the runner, whether OpenAI answers or not (OpenAI up: %s)", async (up) => {
    const c = await signedIn();
    const refresh = (JSON.parse(file()) as { refresh: string }).refresh;
    openai.revokeDown = !up;
    const r = await c.signOut();
    expect(r).toMatchObject({ told: up, reading: { state: "signed_out", email: null, consentAt: null, ownerSignedOut: true } });
    expect(openai.revocations()).toEqual([refresh]);
    expect(holdsToken(inFolder())).toBe(false);
    expect(await c.accessToken()).toEqual({ ok: false, error: CHATGPT_ERRORS.signed_out });
    expect(runner().reading()).toMatchObject({ state: "signed_out", ownerSignedOut: true });
    expect(await c.signOut()).toMatchObject({ told: null });
  });

  it("the login is off the disk before OpenAI is even asked, so stopping half-way leaves nothing", async () => {
    const c = await signedIn();
    let release!: () => void;
    openai.revokeGate = new Promise((r) => (release = r));
    let over = false;
    const out = c.signOut().finally(() => (over = true));
    // OpenAI has been asked and hasn't answered: this is half-way.
    await expect.poll(() => openai.revocations().length).toBe(1);
    expect(over).toBe(false);
    expect(holdsToken(inFolder())).toBe(false);
    release();
    expect(await out).toMatchObject({ told: true });
  });

  it("works on a full disk by deleting the file, and says so when even that fails", async () => {
    await signedIn();
    const c = runner({ writeFile: () => { throw new Error("ENOSPC"); } });
    expect((await c.signOut()).reading.state).toBe("signed_out");
    expect(existsSync(path.join(root, "login.json"))).toBe(false);

    await signedIn();
    const stuck = runner({ writeFile: () => { throw new Error("EROFS"); } });
    // A folder in the file's place is the one thing a plain delete can't take away, for any user.
    rmSync(path.join(root, "login.json"));
    mkdirSync(path.join(root, "login.json", "x"), { recursive: true });
    expect(await code(stuck.signOut())).toBe("not_removed");
  });

  it("a sign-out during a renewal waits for it, then ends the new login, not the used-up one", async () => {
    const c = await signedIn();
    clock += 2 * 60 * MINUTE;
    let release!: () => void;
    openai.gate = new Promise((r) => (release = r));
    const token = c.accessToken();
    await expect.poll(() => openai.refreshes()).toBe(1);
    const out = c.signOut();
    release();
    await token;
    expect((await out).told).toBe(true);
    expect(openai.liveLogins()).toEqual([]);
    expect(holdsToken(inFolder())).toBe(false);
  });
});

describe("no fence, no sign-in", () => {
  it("a runner that can't fence starts nothing and hands nothing out, and keeps a login from before", async () => {
    await signedIn();
    const c = runner({ fence: "unavailable" });
    expect(await code(c.start())).toBe("no_fence");
    expect(await code(c.finish("http://127.0.0.1:50000/auth/callback?code=x&state=y"))).toBe("no_fence");
    expect(await c.accessToken()).toEqual({ ok: false, error: CHATGPT_ERRORS.no_fence });
    expect(c.reading().state).toBe("signed_in");
    // The fence is back after an update: nothing to do again.
    expect(await runner().accessToken()).toMatchObject({ ok: true });
  });

  it("while something works outside the fence nothing is started, saved or handed out", async () => {
    let outside = false;
    const c = await signedIn({ unfencedLive: () => outside });
    outside = true;
    expect(await code(c.start())).toBe("unfenced_run");
    expect(await c.accessToken()).toEqual({ ok: false, error: CHATGPT_ERRORS.unfenced_run });
  });

  it("unfenced work that begins while a sign-in is being completed: nothing is saved, and that login is ended", async () => {
    let outside = false;
    const c = runner({ unfencedLive: () => outside });
    const back = openai.approve((await c.start()).url);
    let release!: () => void;
    openai.gate = new Promise((r) => (release = r));
    const done = code(c.finish(back));
    await expect.poll(() => openai.requests.some((r) => r.form.code)).toBe(true);
    outside = true;
    expect(c.held()).toBe(true);
    const removed = c.removeForUnfenced();
    release();
    expect(await done).toBe("unfenced_run");
    await removed;
    expect(holdsToken(inFolder())).toBe(false);
    await expect.poll(() => openai.liveLogins()).toEqual([]);
  });

  it("removes the login before unfenced work, ends it at OpenAI, and says why", async () => {
    for (const [fence, reason] of [["full", "fence_off"], ["unavailable", "no_fence"]] as const) {
      await signedIn();
      const c = runner({ fence });
      await c.removeForUnfenced();
      expect(holdsToken(inFolder())).toBe(false);
      expect(c.reading()).toMatchObject({ state: "signed_out", reason, ownerSignedOut: true });
      expect(c.held()).toBe(false);
      await expect.poll(() => openai.liveLogins()).toEqual([]);
    }
  });

  it("says and does nothing before unfenced work when nobody is signed in", async () => {
    await runner().removeForUnfenced();
    expect(readings).toEqual([]);
    expect(existsSync(root)).toBe(false);
  });
});
