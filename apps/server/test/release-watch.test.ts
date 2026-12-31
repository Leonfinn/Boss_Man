import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { secrets, settings } from "../src/db/schema.js";
import { buildNtfyRouteReader, compareVersions, COMPOSE_LOG_CAP_COMMAND, releaseWatchService, summarize } from "../src/services/release-watch.js";
import { hostFactsService } from "../src/services/host-facts.js";
import { dataHealthService } from "../src/services/data-health.js";
import type { NotifyInput } from "../src/services/notifications.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const IMAGE_ENV = { BOSSMAN_IMAGE_INSTALL: "1", BOSSMAN_RELEASE_REPO: "example-org/boss-man", BOSSMAN_VERSION: "0.1.0-beta.2" };
const rel = (tag: string, extra: Record<string, unknown> = {}) => ({ tag_name: tag, draft: false, prerelease: tag.includes("-"), html_url: `https://github.com/example-org/boss-man/releases/tag/${tag}`, published_at: "2026-11-26T00:00:00Z", body: "## What's new\n\n- Faster **updates**\n- [Notes](https://example.com/x)", assets: [{ name: "release.json" }], ...extra });

async function setup(releases: unknown, env: Record<string, string> = IMAGE_ENV, opts: { status?: number; throws?: boolean; ntfy?: boolean } = {}) {
  const { db, close: c } = await openPglite();
  close = c;
  const sent: NotifyInput[] = [];
  const urls: string[] = [];
  let clock = Date.parse("2026-11-26T10:00:00Z");
  let body: unknown = releases;
  const svc = releaseWatchService(db, {
    env,
    now: () => new Date(clock),
    fetch: (async (url: string) => {
      urls.push(String(url));
      if (opts.throws) throw new Error("getaddrinfo ENOTFOUND");
      return new Response(JSON.stringify(body), { status: opts.status ?? 200 });
    }) as unknown as typeof fetch,
    notify: async (n) => void sent.push(n),
    hasNtfy: async () => opts.ntfy ?? false,
  });
  return { svc, sent, urls, advance: (ms: number) => void (clock += ms), set: (b: unknown) => void (body = b) };
}

describe("compareVersions", () => {
  it("orders pre-releases before their release and numbers numerically", () => {
    expect(compareVersions("0.1.0-beta.2", "0.1.0-beta.10")).toBe(-1);
    expect(compareVersions("0.1.0-beta.9", "0.1.0")).toBe(-1);
    expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });
});

describe("summarize", () => {
  it("gives plain words: no headings marks, bullets or links", () => {
    expect(summarize("## What's new\n\n- Faster **updates**\n- [Notes](https://example.com/x)")).toBe("What's new Faster updates Notes");
    expect(summarize("x".repeat(400)).length).toBeLessThanOrEqual(280);
    expect(summarize(null)).toBe("");
  });
});

describe("release watch", () => {
  it("is off on a source install: no check, no note, nothing offered", async () => {
    const t = await setup([rel("v0.1.0-beta.3")], {});
    expect(t.svc.active).toBe(false);
    expect(await t.svc.check()).toEqual({ active: false });
    expect(await t.svc.status()).toEqual({ active: false });
    expect(t.urls).toEqual([]);
    expect(t.sent).toEqual([]);
  });

  it("asks the configured repo, tells once per version with the version and notes link, and offers it", async () => {
    const t = await setup([rel("v0.1.0-beta.1"), rel("v0.1.0-beta.3"), rel("v0.1.0-beta.2")]);
    const v = await t.svc.check();
    expect(t.urls).toEqual(["https://api.github.com/repos/example-org/boss-man/releases?per_page=30"]);
    expect(v).toMatchObject({ active: true, channel: "beta", couldntCheck: false, available: { version: "0.1.0-beta.3" } });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ level: "note", title: "Boss Man 0.1.0-beta.3 is available", noPush: true, link: "#/settings/updates" });
    expect(t.sent[0]!.body).toContain("Faster updates");
    expect(t.sent[0]!.body).toContain("https://github.com/example-org/boss-man/releases/tag/v0.1.0-beta.3");
    // The same version is not announced again, but a newer one is.
    t.advance(25 * 3_600_000);
    await t.svc.check();
    expect(t.sent).toHaveLength(1);
    t.set([rel("v0.1.0-beta.4")]);
    await t.svc.check();
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.title).toBe("Boss Man 0.1.0-beta.4 is available");
  });

  it("does not offer unsigned, draft, older or (on a stable install) pre-release versions", async () => {
    const t = await setup([rel("v0.1.0-beta.9", { assets: [] }), rel("v0.1.0-beta.8", { draft: true }), rel("v0.1.0-beta.1")]);
    expect((await t.svc.check()).active && (await t.svc.status())).toMatchObject({ available: null });
    expect(t.sent).toEqual([]);
    const s = await setup([rel("v0.2.0-beta.1"), rel("v0.2.0")], { ...IMAGE_ENV, BOSSMAN_VERSION: "0.1.0" });
    expect(await s.svc.check()).toMatchObject({ channel: "stable", available: { version: "0.2.0" } });
    const u = await setup([rel("v0.2.0-beta.1")], { ...IMAGE_ENV, BOSSMAN_VERSION: "0.1.0" });
    expect(await u.svc.check()).toMatchObject({ available: null });
  });

  it("says couldn't check quietly when GitHub fails, keeps the last answer, and retries within the hour", async () => {
    const bad = await setup([], IMAGE_ENV, { throws: true });
    expect(await bad.svc.check()).toMatchObject({ couldntCheck: true, available: null });
    expect(bad.sent).toEqual([]);
    expect(await bad.svc.due()).toBe(false);
    bad.advance(61 * 60_000);
    expect(await bad.svc.due()).toBe(true);
    const err = await setup([], IMAGE_ENV, { status: 503 });
    expect(await err.svc.check()).toMatchObject({ couldntCheck: true });
  });

  it("is due daily after a good check, and never when the owner turned it off", async () => {
    const t = await setup([rel("v0.1.0-beta.3")]);
    expect(await t.svc.due()).toBe(true);
    await t.svc.check();
    expect(await t.svc.due()).toBe(false);
    t.advance(23 * 3_600_000);
    expect(await t.svc.due()).toBe(false);
    t.advance(2 * 3_600_000);
    expect(await t.svc.due()).toBe(true);
    await t.svc.setOptions({ enabled: false });
    expect(await t.svc.due()).toBe(false);
  });

  it("tells nothing and calls nothing while switched off", async () => {
    const t = await setup([rel("v0.1.0-beta.3")]);
    await t.svc.setOptions({ enabled: false });
    expect(await t.svc.check()).toMatchObject({ enabled: false, available: null });
    expect(t.urls).toEqual([]);
    expect(t.sent).toEqual([]);
  });

  it("sends to the phone only when the owner turned it on and ntfy is set up", async () => {
    const off = await setup([rel("v0.1.0-beta.3")], IMAGE_ENV, { ntfy: true });
    await off.svc.check();
    expect(off.sent[0]).toMatchObject({ noPush: true });
    const on = await setup([rel("v0.1.0-beta.3")], IMAGE_ENV, { ntfy: true });
    await on.svc.setOptions({ ntfy: true });
    await on.svc.check();
    expect(on.sent[0]).toMatchObject({ phoneOptIn: expect.any(String) });
    expect(on.sent[0]!.noPush).toBeUndefined();
    const noServer = await setup([rel("v0.1.0-beta.3")], IMAGE_ENV, { ntfy: false });
    await noServer.svc.setOptions({ ntfy: true });
    await noServer.svc.check();
    expect(noServer.sent[0]).toMatchObject({ noPush: true });
  });

  it("stops offering a version once the install runs it", async () => {
    const t = await setup([rel("v0.1.0-beta.3")], { ...IMAGE_ENV, BOSSMAN_VERSION: "0.1.0-beta.3" });
    expect(await t.svc.check()).toMatchObject({ active: true, available: null });
    expect(t.sent).toEqual([]);
  });
});

// BOS-2713: the Install button's server half. The updater is a fake that answers on its private address.
describe("install through the updater", () => {
  const SERVER_DIGEST = `sha256:${"7".repeat(64)}`;
  let shared: Awaited<ReturnType<typeof openPglite>>["db"] | undefined;
  let closeShared: (() => Promise<void>) | undefined;
  afterAll(async () => {
    await closeShared?.();
    shared = undefined;
  });
  const LINKED = { ...IMAGE_ENV, BOSSMAN_UPDATER_URL: "http://updater:3106", BOSSMAN_UPDATER_KEY_FILE: "/run/updater/key" };

  async function linkedSetup(
    env: Record<string, string> = LINKED,
    opts: {
      moveStatus?: number;
      releaseJson?: unknown;
      releaseStatus?: number;
      updaterDown?: boolean;
      now?: () => Date;
      watchConfigStatus?: number;
    } = {},
  ) {
    // One database for the whole block (each PGlite takes about 0.7 CPU-seconds and real memory); the stored watch row is cleared per call.
    if (!shared) {
      const o = await openPglite();
      shared = o.db;
      closeShared = o.close;
    }
    const db = shared;
    await db.delete(settings);
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    let status: Record<string, unknown> = { stage: "idle", version: null, error: null, report: null };
    const sentNotes: NotifyInput[] = [];
    const wokeCeo: Array<{ note: string; reason: string }> = [];
    let alertRouteStatus = 200;
    let watchConfigStatus = opts.watchConfigStatus ?? 200;
    let ntfyRoute: { url: string; topic: string; token: string | null } | null = null;
    let updaterDown = opts.updaterDown ?? false;
    const secretsMap = new Map<string, string>();
    let secretSeq = 0;
    let failSecretReveal = false;
    const svc = releaseWatchService(db, {
      env,
      readKey: () => "the-key\n",
      now: opts.now ?? (() => new Date("2026-11-26T10:00:00Z")),
      fetch: (async (url: string, init?: RequestInit) => {
        const u = String(url);
        const headers = new Headers(init?.headers);
        calls.push({ url: u, method: init?.method ?? "GET", auth: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (u.startsWith("https://api.github.com/")) return new Response(JSON.stringify([rel("v0.1.0-beta.3")]), { status: 200 });
        if (u.includes("/releases/download/")) return new Response(JSON.stringify(opts.releaseJson ?? { images: [{ name: "boss-man-launcher", digest: `sha256:${"1".repeat(64)}` }, { name: "boss-man-server", digest: SERVER_DIGEST }] }), { status: opts.releaseStatus ?? 200 });
        if (updaterDown) throw new Error("ECONNREFUSED");
        if (u.endsWith("/status")) return new Response(JSON.stringify(status), { status: 200 });
        if (u.endsWith("/move")) return new Response(JSON.stringify(opts.moveStatus === 409 ? { error: "busy" } : opts.moveStatus === 400 ? { error: "bad_request", message: "version is not a release number." } : { accepted: true }), { status: opts.moveStatus ?? 202 });
        if (u.endsWith("/ack")) return new Response(JSON.stringify(status), { status: 200 });
        if (u.endsWith("/watch/alert-route")) return new Response(JSON.stringify({ ok: alertRouteStatus === 200 }), { status: alertRouteStatus });
        if (u.endsWith("/watch/config")) return new Response(JSON.stringify({ ok: watchConfigStatus === 200 }), { status: watchConfigStatus });
        return new Response("{}", { status: 404 });
      }) as unknown as typeof fetch,
      notify: async (n) => void sentNotes.push(n),
      hasNtfy: async () => false,
      readNtfyRoute: async () => ntfyRoute,
      wakeCeo: async (note, reason) => void wokeCeo.push({ note, reason }),
      watchTokenSecret: {
        save: async (existingId, token) => {
          const id = existingId && secretsMap.has(existingId) ? existingId : `sec-${++secretSeq}`;
          secretsMap.set(id, token);
          return id;
        },
        reveal: async (id) => {
          if (failSecretReveal) throw new Error("kms unavailable");
          return secretsMap.get(id) ?? null;
        },
        remove: async (id) => {
          secretsMap.delete(id);
        },
      },
    });
    return {
      db,
      svc,
      calls,
      sentNotes,
      wokeCeo,
      secretsMap,
      setStatus: (s: Record<string, unknown>) => void (status = s),
      setUpdaterDown: (down: boolean) => void (updaterDown = down),
      setAlertRouteStatus: (s: number) => void (alertRouteStatus = s),
      setWatchConfigStatus: (s: number) => void (watchConfigStatus = s),
      setNtfyRoute: (r: { url: string; topic: string; token: string | null } | null) => void (ntfyRoute = r),
      setFailSecretReveal: (f: boolean) => void (failSecretReveal = f),
    };
  }

  it("sends the updater exactly the version on offer and the server digest from release.json, with the key", async () => {
    const t = await linkedSetup();
    await t.svc.check();
    await t.svc.install("0.1.0-beta.3");
    const move = t.calls.find((c) => c.url.endsWith("/move"))!;
    expect(move).toMatchObject({ url: "http://updater:3106/move", method: "POST", auth: "Bearer the-key", body: { version: "0.1.0-beta.3", serverDigest: SERVER_DIGEST } });
    expect(Object.keys(move.body as object).sort()).toEqual(["serverDigest", "version"]);
    expect(t.calls.find((c) => c.url.includes("/releases/download/"))!.url).toBe("https://github.com/example-org/boss-man/releases/download/v0.1.0-beta.3/release.json");
  });

  it("BOS-2935: the saved runner add-ons choice rides on each install, read fresh; cleared, the request is the plain two keys", async () => {
    const t = await linkedSetup();
    await t.svc.check();
    await t.svc.setRunnerAddons(["agent-browser", "webkit"]);
    expect(await t.svc.runnerAddonsChoice()).toMatchObject({ enabled: true, imageInstall: true, saved: ["agent-browser", "webkit"] });
    await t.svc.install("0.1.0-beta.3");
    expect(t.calls.filter((c) => c.url.endsWith("/move")).at(-1)!.body).toEqual({ version: "0.1.0-beta.3", serverDigest: SERVER_DIGEST, runnerAddons: true });
    await t.svc.setRunnerAddons([]);
    await t.svc.install("0.1.0-beta.3");
    expect(Object.keys(t.calls.filter((c) => c.url.endsWith("/move")).at(-1)!.body as object).sort()).toEqual(["serverDigest", "version"]);
  });

  it("BOS-2935: an updater that refuses the add-ons field (older than this release) still gets the install, without it", async () => {
    const t = await linkedSetup(LINKED, { moveStatus: 400 });
    await t.svc.check();
    await t.svc.setRunnerAddons(["webkit"]);
    await expect(t.svc.install("0.1.0-beta.3")).rejects.toMatchObject({ status: 502 });
    const moves = t.calls.filter((c) => c.url.endsWith("/move"));
    expect(moves).toHaveLength(2);
    expect(Object.keys(moves[1]!.body as object).sort()).toEqual(["serverDigest", "version"]);
  });

  it("refuses a version that is not the one on offer, and does not call the updater", async () => {
    const t = await linkedSetup();
    await t.svc.check();
    await expect(t.svc.install("9.9.9")).rejects.toMatchObject({ status: 409 });
    await expect(t.svc.install(undefined)).rejects.toMatchObject({ status: 409 });
    expect(t.calls.some((c) => c.url.endsWith("/move"))).toBe(false);
  });

  it("an install made before the link existed says so, and never calls anything", async () => {
    const t = await linkedSetup(IMAGE_ENV);
    const v = await t.svc.check();
    expect(v).toMatchObject({ active: true, install: { linked: false, updater: null } });
    await expect(t.svc.install("0.1.0-beta.3")).rejects.toThrow(/before the Install button existed/);
    expect(t.calls.filter((c) => !c.url.startsWith("https://api.github.com/"))).toEqual([]);
  });

  it("a source install offers and does nothing", async () => {
    const t = await linkedSetup({});
    await expect(t.svc.install("0.1.0-beta.3")).rejects.toMatchObject({ status: 409 });
    expect(t.calls).toEqual([]);
  });

  it("reads plainly when the updater is busy, refuses, or can't be reached; and when release.json is missing or has no server image", async () => {
    const busy = await linkedSetup(LINKED, { moveStatus: 409 });
    await busy.svc.check();
    await expect(busy.svc.install("0.1.0-beta.3")).rejects.toThrow(/already running/);
    const refused = await linkedSetup(LINKED, { moveStatus: 400 });
    await refused.svc.check();
    await expect(refused.svc.install("0.1.0-beta.3")).rejects.toThrow(/not a release number/);
    const down = await linkedSetup(LINKED, { updaterDown: true });
    await down.svc.check();
    await expect(down.svc.install("0.1.0-beta.3")).rejects.toThrow(/did not answer/);
    const gone = await linkedSetup(LINKED, { releaseStatus: 404 });
    await gone.svc.check();
    await expect(gone.svc.install("0.1.0-beta.3")).rejects.toThrow(/Couldn't download/);
    const noServer = await linkedSetup(LINKED, { releaseJson: { images: [{ name: "boss-man-launcher", digest: `sha256:${"1".repeat(64)}` }] } });
    await noServer.svc.check();
    await expect(noServer.svc.install("0.1.0-beta.3")).rejects.toThrow(/does not name a server image/);
    // Without a usable release.json nothing is sent to the updater at all.
    expect(gone.calls.some((c) => c.url.endsWith("/move"))).toBe(false);
    expect(noServer.calls.some((c) => c.url.endsWith("/move"))).toBe(false);
  });

  it("shows the updater's progress and report in the line, quietly empty when it can't be asked", async () => {
    const t = await linkedSetup();
    t.setStatus({ stage: "soaking", version: "0.1.0-beta.3", error: null, report: null });
    expect(await t.svc.check()).toMatchObject({ install: { linked: true, updater: { stage: "soaking", version: "0.1.0-beta.3" } } });
    t.setStatus({ stage: "rolled-back", version: "0.1.0-beta.3", error: { code: "colour_unhealthy", message: "It did not start." }, report: { level: "problem", text: "Went back.", acknowledged: false } });
    expect(await t.svc.status()).toMatchObject({ install: { updater: { stage: "rolled-back", error: { message: "It did not start." }, report: { level: "problem", text: "Went back." } } } });
    const down = await linkedSetup(LINKED, { updaterDown: true });
    expect(await down.svc.status()).toMatchObject({ install: { linked: true, updater: null } });
  });

  it("acknowledge tells the updater, with the key and no body", async () => {
    const t = await linkedSetup();
    await t.svc.acknowledge();
    expect(t.calls.find((c) => c.url.endsWith("/ack"))).toMatchObject({ method: "POST", auth: "Bearer the-key", body: undefined });
  });

  it("refuses an updater address that is not a plain private http host", async () => {
    for (const url of ["https://updater:3106", "http://updater:3106/x", "http://user@evil.example/", "ftp://updater"]) {
      const t = await linkedSetup({ ...LINKED, BOSSMAN_UPDATER_URL: url });
      expect(await t.svc.status()).toMatchObject({ install: { linked: false } });
    }
  });

  it("BOS-4040: parses updater watch status, syncs ntfy alert route (ignoring 404 on older updaters), and reports each outage incident once", async () => {
    const t = await linkedSetup();
    const watchPayload = {
      version: 1,
      enabled: true,
      checkedAt: "2026-12-09T03:05:00Z",
      state: "healthy",
      consecutiveFails: 0,
      alertChannel: "ntfy_local",
      heartbeatConfigured: true,
      downSince: null,
      pausedUntil: null,
      lastIncident: {
        id: "watch-101",
        startedAt: "2026-12-09T03:00:00Z",
        recoveredAt: "2026-12-09T03:03:15Z",
        cause: "server_exited",
        action: "start_server",
        outcome: "recovered",
        paged: false,
        alertUndelivered: false,
        evidenceFile: "/state/watch-evidence.log",
      },
    };
    t.setStatus({ stage: "idle", version: null, error: null, report: null, watch: watchPayload });

    const view = await t.svc.status();
    expect(view).toMatchObject({ active: true, install: { linked: true, updater: { watch: { state: "healthy", alertChannel: "ntfy_local", heartbeatConfigured: true } } } });
    expect(await t.svc.watchStatus()).toMatchObject({ state: "healthy", heartbeatConfigured: true });

    // Sync saved ntfy route to updater
    t.setNtfyRoute({ url: "http://ntfy:80", topic: "bm_topic", token: "tk_test_token" });
    expect(await t.svc.syncAlertRoute()).toBe(true);
    expect(t.calls.find((c) => c.url.endsWith("/watch/alert-route"))).toMatchObject({
      method: "PUT",
      auth: "Bearer the-key",
      body: { ntfy: { url: "http://ntfy:80", topic: "bm_topic", token: "tk_test_token" } },
    });

    // Older updater returning 404 silently returns false without throwing
    t.setAlertRouteStatus(404);
    expect(await t.svc.syncAlertRoute({ url: "http://ntfy:80", topic: "bm_topic", token: null })).toBe(false);

    // Syncing incident raises one quiet browser-only flag and wakes CEO once (deduped on repeat)
    expect(await t.svc.syncWatchIncident()).toBe(true);
    expect(t.sentNotes).toHaveLength(1);
    expect(t.sentNotes[0]).toMatchObject({ level: "flag", noPush: true, title: "Boss Man recovered from an outage", link: "#/settings/updates" });
    expect(t.wokeCeo).toHaveLength(1);
    expect(t.wokeCeo[0]!.note).toContain("watch-101");

    // Second sync with same incident id does nothing
    expect(await t.svc.syncWatchIncident()).toBe(false);
    expect(t.sentNotes).toHaveLength(1);
    expect(t.wokeCeo).toHaveLength(1);
  });

  it("BOS-4212 #1: failed settings read or secret reveal never wipes or downgrades the updater's saved ntfy route", async () => {
    const logs: string[] = [];
    const { db, close: c } = await openPglite(undefined, { fresh: true });
    close = c;
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const reader = buildNtfyRouteReader({
      getSettings: async () => ({ ntfy: { url: "http://ntfy:80", topic: "bm", tokenSecretId: "sec-1" } }),
      revealSecret: async () => null,
    });
    await expect(reader()).rejects.toThrow(/could not be revealed/);

    const readerThrows = buildNtfyRouteReader({
      getSettings: async () => {
        throw new Error("db timeout");
      },
      revealSecret: async () => "tk_ok",
    });
    await expect(readerThrows()).rejects.toThrow(/db timeout/);

    const readerOk = buildNtfyRouteReader({
      getSettings: async () => ({ ntfy: { url: "http://ntfy:80", topic: "bm", tokenSecretId: "sec-1" } }),
      revealSecret: async () => "tk_ok",
    });
    expect(await readerOk()).toEqual({ url: "http://ntfy:80", topic: "bm", token: "tk_ok" });

    const svc = releaseWatchService(db, {
      env: LINKED,
      readKey: () => "the-key\n",
      fetch: (async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch,
      notify: async () => undefined,
      hasNtfy: async () => true,
      readNtfyRoute: reader,
      log: (m) => void logs.push(m),
    });

    // When readNtfyRoute throws, syncAlertRoute returns false and NEVER calls PUT /watch/alert-route
    expect(await svc.syncAlertRoute()).toBe(false);
    expect(calls).toEqual([]);
    expect(logs.some((l) => l.includes("keeping existing updater route"))).toBe(true);
  });

  it("BOS-4180 + BOS-4126: passes through alertDeliveryProved, configWarnings, and composeLogCaps and sends one deduped log-cap alert that clears once applied", async () => {
    const t = await linkedSetup();
    t.setStatus({
      stage: "idle",
      version: null,
      error: null,
      report: null,
      watch: {
        version: 1,
        enabled: true,
        checkedAt: "2026-12-22T19:00:00Z",
        state: "healthy",
        consecutiveFails: 0,
        alertChannel: "ntfy_local",
        alertDeliveryProved: false,
        heartbeatConfigured: false,
        downSince: null,
        pausedUntil: null,
        lastIncident: null,
        configWarnings: ["HEARTBEAT_URL must start with http:// or https://; outside heartbeat pings were disabled."],
      },
      composeLogCaps: {
        uncapped: ["db", "backup", "proxy"],
        ceilingMb: 30,
        checkedAt: "2026-12-22T19:00:00Z",
      },
    });

    const view = await t.svc.status();
    expect(view).toMatchObject({
      active: true,
      install: {
        linked: true,
        updater: {
          watch: {
            alertDeliveryProved: false,
            configWarnings: ["HEARTBEAT_URL must start with http:// or https://; outside heartbeat pings were disabled."],
          },
          composeLogCaps: { uncapped: ["db", "backup", "proxy"], ceilingMb: 30 },
        },
      },
    });

    // Sends ONE deduped owner alert naming the uncapped services and exact command
    expect(await t.svc.syncLogCapNotice()).toBe(true);
    expect(t.sentNotes).toHaveLength(1);
    expect(t.sentNotes[0]).toMatchObject({
      level: "flag",
      title: "Container log limit missing on older install",
      link: "#/settings/updates",
    });
    expect(t.sentNotes[0]!.body).toContain("db, backup, proxy");
    expect(t.sentNotes[0]!.body).toContain("30 MB");
    expect(t.sentNotes[0]!.body).toContain(COMPOSE_LOG_CAP_COMMAND);
    expect(t.sentNotes[0]!.body).toContain("database volume and backups are untouched");
    // The command restarts the database container: the owner is told before they run it, and where the newer file is.
    expect(t.sentNotes[0]!.body).toContain("It restarts the database, so Boss Man is offline while that happens");
    expect(t.sentNotes[0]!.body).toMatch(/https:\/\/github\.com\/[^ ]+\/releases /);

    // Repeat with same uncapped services -> no duplicate alert
    expect(await t.svc.syncLogCapNotice()).toBe(false);
    expect(t.sentNotes).toHaveLength(1);

    // Nor when a container drops off the list and comes back while the command is still owed, or when the updater has no reading
    const caps = (uncapped: string[]) => ({ uncapped, ceilingMb: 30, checkedAt: "2026-12-22T19:01:00Z" });
    for (const given of [caps(["db", "proxy"]), null, caps(["db", "backup", "proxy"])]) {
      expect(await t.svc.syncLogCapNotice(given)).toBe(false);
    }
    expect(t.sentNotes).toHaveLength(1);
    // A container that was not in the alert is news
    expect(await t.svc.syncLogCapNotice(caps(["db", "proxy", "setup"]))).toBe(true);
    expect(await t.svc.syncLogCapNotice(caps(["db", "backup", "proxy", "setup"]))).toBe(false);
    expect(t.sentNotes).toHaveLength(2);

    // Once all services are capped -> clears seen marker
    t.setStatus({
      stage: "idle",
      version: null,
      error: null,
      report: null,
      composeLogCaps: { uncapped: [], ceilingMb: 30, checkedAt: "2026-12-22T19:05:00Z" },
    });
    expect(await t.svc.syncLogCapNotice()).toBe(false);
    expect(t.sentNotes).toHaveLength(2);

    // If a service later becomes uncapped again -> alerts once again
    t.setStatus({
      stage: "idle",
      version: null,
      error: null,
      report: null,
      composeLogCaps: { uncapped: ["proxy"], ceilingMb: 30, checkedAt: "2026-12-22T19:10:00Z" },
    });
    expect(await t.svc.syncLogCapNotice()).toBe(true);
    expect(t.sentNotes).toHaveLength(3);
  });

  it("BOS-4655: parses per-container readings from updater /status, feeds hostFacts and dataHealth, keeps a recent reading across a brief drop, and expires old readings", async () => {
    const MB = 1024 ** 2;
    const GB = 1024 ** 3;
    let nowMs = Date.now();
    const readAt = new Date(nowMs - 30_000).toISOString();
    const t = await linkedSetup(LINKED, { now: () => new Date(nowMs) });
    t.setStatus({
      stage: "idle",
      version: null,
      error: null,
      report: null,
      containers: {
        install: "boss-man",
        checkedAt: readAt,
        containers: {
          "boss-man-server-blue": { memoryBytes: 800 * MB, memoryLimitBytes: 2 * GB, logDriver: "json-file", logLimitBytes: 10 * MB, logLimited: true, logBytes: 12345, service: "server-blue", install: "boss-man" },
          "boss-man-db-1": { memoryBytes: 250 * MB, logDriver: "json-file", logLimited: false, project: "boss-man", service: "db", install: "boss-man" },
          "boss-man-runner-acme": { memoryBytes: 2 * GB, memoryLimitBytes: 6 * GB, logDriver: "json-file", logLimitBytes: 10 * MB, logLimited: true, install: "boss-man", launcher: true },
          "boss-man-proxy-1": { memoryBytes: 70 * MB, memoryLimitBytes: 256 * MB, logDriver: "local", logLimited: true, project: "boss-man", service: "proxy", install: "boss-man" },
        },
      },
    });

    const parsed = await t.svc.containerReadings();
    expect(parsed).not.toBeNull();
    // Any stray logBytes field is stripped by the parser.
    expect("logBytes" in parsed!.containers["boss-man-server-blue"]!).toBe(false);

    const hostFacts = hostFactsService({
      db: t.db,
      now: () => new Date(nowMs),
      imageContainers: () => t.svc.containerReadings(),
      imageContainersLastAt: () => t.svc.lastContainerReadingsAt(),
    });
    const synced = await hostFacts.sync();
    expect(synced.facts["container.boss-man-server-blue.memoryBytes"]?.value).toBe(String(800 * MB));
    expect(synced.facts["container.boss-man-server-blue.memoryLimitBytes"]?.value).toBe(String(2 * GB));
    expect(synced.facts["container.boss-man-server-blue.logLimitBytes"]?.value).toBe(String(10 * MB));
    expect(synced.facts["container.boss-man-runner-acme.memoryBytes"]?.value).toBe(String(2 * GB));
    expect(Object.keys(synced.facts).filter((k) => k.endsWith(".logBytes"))).toEqual([]);

    const healthSvc = dataHealthService(t.db, {
      now: () => new Date(nowMs),
      statfs: () => ({ bavail: 50 * 1024 ** 2, blocks: 100 * 1024 ** 2, bsize: 1024 }),
      containersStatus: () => hostFacts.containersStatus(),
      imageInstall: () => true,
    });
    const health = await healthSvc.read();
    expect(health.memoryMissing).toBeNull();
    expect(health.memoryStaleSince).toBeNull();
    expect(health.memory?.readAt).toBe(readAt);
    expect(health.memory?.totalBytes).toBe(800 * MB + 250 * MB + 2 * GB + 70 * MB);
    expect(health.memory?.noLogLimit).toEqual(["boss-man-db-1"]);
    expect(health.memory?.logSizeNotMeasured).toBe(true);

    // If the updater briefly restarts (connection refused), containerReadings keeps the last good snapshot while fresh.
    t.setUpdaterDown(true);
    const cached = await t.svc.containerReadings();
    expect(cached).toEqual(parsed);

    // Once the last reading ages past 15 minutes (updater still down, rolled back, or Docker reads failing), stop
    // returning it as current and report memoryStaleSince instead of old figures.
    nowMs += 20 * 60_000;
    expect(await t.svc.containerReadings()).toBeNull();
    expect(t.svc.lastContainerReadingsAt()).toBe(readAt);
    const staleHealth = await healthSvc.read();
    expect(staleHealth.memory).toBeNull();
    expect(staleHealth.memoryStaleSince).toBe(readAt);

    // Even if the updater answers HTTP 200 with an old checkedAt (e.g. Docker reads failing for a week), it stays stale.
    t.setUpdaterDown(false);
    expect(await t.svc.containerReadings()).toBeNull();
    expect((await healthSvc.read()).memory).toBeNull();
    expect((await healthSvc.read()).memoryStaleSince).toBe(readAt);
  });

  it("BOS-4609: detects TrueNAS Apps install, saves/removes outside heartbeat and alert addresses, keeps token encrypted and never returned, and preserves token on reveal failure", async () => {
    const TRUENAS_ENV = { ...IMAGE_ENV, BOSSMAN_UPDATER_URL: "http://ix-boss-man-updater:3106", BOSSMAN_UPDATER_KEY_FILE: "/run/updater/key" };
    const t = await linkedSetup(TRUENAS_ENV);
    const plainToken = ["tk", "truenas", "alert", "secret"].join("_");

    // TrueNAS Apps install detected; normal Docker install is false
    expect(await t.svc.status()).toMatchObject({ active: true, trueNasApp: true, watchConfig: { heartbeatUrl: null, ntfyAlert: null, webhookUrl: null } });
    const nonTruenas = await linkedSetup(LINKED);
    expect(await nonTruenas.svc.status()).toMatchObject({ active: true, trueNasApp: false });

    // Save heartbeat, explicit ntfy alert (with token) and webhook
    const saved = await t.svc.setWatchConfig({
      heartbeatUrl: "https://hc-ping.example.com/check-4609",
      ntfyAlert: { url: "https://ntfy.example.com/", topic: "bm_alerts", token: plainToken },
      webhookUrl: "https://hooks.example.com/alert",
    });
    expect(saved.synced).toBe(true);
    expect(saved.syncNote).toBeNull();
    // Browser-facing view never contains the token or secret id
    expect(JSON.stringify(saved.view)).not.toContain(plainToken);
    expect(JSON.stringify(saved.view)).not.toContain("sec-1");
    expect(saved.view).toMatchObject({
      active: true,
      trueNasApp: true,
      watchConfig: {
        heartbeatUrl: "https://hc-ping.example.com/check-4609",
        ntfyAlert: { url: "https://ntfy.example.com", topic: "bm_alerts", hasToken: true },
        webhookUrl: "https://hooks.example.com/alert",
      },
    });
    expect(t.secretsMap.get("sec-1")).toBe(plainToken);
    expect(t.calls.filter((c) => c.url.endsWith("/watch/config")).at(-1)).toMatchObject({
      method: "PUT",
      auth: "Bearer the-key",
      body: {
        heartbeatUrl: "https://hc-ping.example.com/check-4609",
        ntfyAlert: { url: "https://ntfy.example.com", topic: "bm_alerts", token: plainToken },
        webhookUrl: "https://hooks.example.com/alert",
      },
    });

    // Updating only heartbeat preserves ntfyAlert + its secret token without re-entering it
    await t.svc.setWatchConfig({ heartbeatUrl: null });
    expect(t.calls.filter((c) => c.url.endsWith("/watch/config")).at(-1)!.body).toEqual({
      heartbeatUrl: null,
      ntfyAlert: { url: "https://ntfy.example.com", topic: "bm_alerts", token: plainToken },
      webhookUrl: "https://hooks.example.com/alert",
    });

    // Transient secret-reveal failure during background sync NEVER overwrites updater with token: null
    const beforeCalls = t.calls.filter((c) => c.url.endsWith("/watch/config")).length;
    t.setFailSecretReveal(true);
    expect((await t.svc.syncWatchConfig()).ok).toBe(false);
    expect(t.calls.filter((c) => c.url.endsWith("/watch/config")).length).toBe(beforeCalls);
    t.setFailSecretReveal(false);

    // Clearing token deletes the stored secret and pushes token: null
    const clearedToken = await t.svc.setWatchConfig({ ntfyAlert: { url: "https://ntfy.example.com", topic: "bm_alerts", token: null } });
    expect(t.secretsMap.size).toBe(0);
    expect(clearedToken.view).toMatchObject({ watchConfig: { ntfyAlert: { url: "https://ntfy.example.com", topic: "bm_alerts", hasToken: false } } });
    expect(t.calls.filter((c) => c.url.endsWith("/watch/config")).at(-1)!.body).toEqual({
      heartbeatUrl: null,
      ntfyAlert: { url: "https://ntfy.example.com", topic: "bm_alerts", token: null },
      webhookUrl: "https://hooks.example.com/alert",
    });

    // Removing ntfyAlert and webhook clears them cleanly
    await t.svc.setWatchConfig({ ntfyAlert: null, webhookUrl: null });
    expect(await t.svc.status()).toMatchObject({ watchConfig: { heartbeatUrl: null, ntfyAlert: null, webhookUrl: null } });

    // Invalid URL or embedded credentials are refused with 400 and never echo raw value
    const credUrl = Object.assign(new URL("https://hc.example.com/1"), { username: "u", password: "p" }).toString();
    await expect(t.svc.setWatchConfig({ heartbeatUrl: credUrl })).rejects.toThrow(/must not contain a username or password/);
    await expect(t.svc.setWatchConfig({ ntfyAlert: { url: "https://ntfy.example.com", topic: "bad topic!" } })).rejects.toThrow(/1 to 64 letters/);
    await expect(t.svc.setWatchConfig({ ntfyAlert: { url: "https://ntfy.example.com", token: "bad\ntoken" } })).rejects.toThrow(
      "The ntfy alert token must be one line of up to 500 characters.",
    );

    // Older updater (404) saves in DB and returns Soo-approved plain note
    t.setWatchConfigStatus(404);
    const oldUp = await t.svc.setWatchConfig({ heartbeatUrl: "https://hc-ping.example.com/later" });
    expect(oldUp.synced).toBe(false);
    expect(oldUp.syncNote).toBe(
      "Your change is saved, but the updater is still on an older release and can't use it yet. Boss Man passes it on by itself once the updater is updated, which is the last step of an update.",
    );

    // TrueNAS log-cap notice never mentions images.env or the docker compose --env-file images.env command
    expect(await t.svc.syncLogCapNotice({ uncapped: ["db"], ceilingMb: 30, checkedAt: "2026-11-26T10:00:00Z" })).toBe(true);
    expect(t.sentNotes.at(-1)!.body).not.toContain("images.env");
    expect(t.sentNotes.at(-1)!.body).toBe(
      "No log limit is set for: db. Docker keeps these logs until the disk fills. Settings → Server and runner → Updates shows the steps to add a limit on TrueNAS. The notice there clears by itself about 5 minutes after the limit is in place.",
    );
  });

  it("BOS-4609: PUT /api/release-watch/watch-config requires owner auth, encrypts token in secrets table, sets no-store, and never returns or stores plaintext token", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bm-watch-route-"));
    const keyFile = path.join(tmp, "key");
    writeFileSync(keyFile, "updater-route-test-key-1234567890abcdef\n", { mode: 0o600 });
    const prevEnv: Record<string, string | undefined> = {
      BOSSMAN_IMAGE_INSTALL: process.env.BOSSMAN_IMAGE_INSTALL,
      BOSSMAN_RELEASE_REPO: process.env.BOSSMAN_RELEASE_REPO,
      BOSSMAN_VERSION: process.env.BOSSMAN_VERSION,
      BOSSMAN_UPDATER_URL: process.env.BOSSMAN_UPDATER_URL,
      BOSSMAN_UPDATER_KEY_FILE: process.env.BOSSMAN_UPDATER_KEY_FILE,
    };
    process.env.BOSSMAN_IMAGE_INSTALL = "1";
    process.env.BOSSMAN_RELEASE_REPO = "example-org/boss-man";
    process.env.BOSSMAN_VERSION = "0.1.0-beta.8";
    process.env.BOSSMAN_UPDATER_URL = "http://ix-boss-man-updater:3106";
    process.env.BOSSMAN_UPDATER_KEY_FILE = keyFile;

    const updaterBodies: unknown[] = [];
    const { db, close: closeDb } = await openPglite();
    const built = await buildApp({
      db,
      master: { version: 1, key: randomBytes(32) },
      secureCookies: false,
      tickOnWake: false,
      limits: { quickBatchMs: 0 },
      workspaceRoot: "/ws",
      fetch: (async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith("/watch/config")) {
          updaterBodies.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.endsWith("/status")) {
          return new Response(JSON.stringify({ stage: "idle", version: null, error: null, report: null }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    try {
      // Unauthenticated request refused
      const unauth = await built.app.inject({ method: "PUT", url: "/api/release-watch/watch-config", payload: { heartbeatUrl: "https://hc.example.com/1" } });
      expect(unauth.statusCode).toBe(401);

      // Sign in as owner
      const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
      const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
      const secretToken = ["tk", "route", "encrypted", "token"].join("_");

      const putRes = await built.app.inject({
        method: "PUT",
        url: "/api/release-watch/watch-config",
        headers: { cookie },
        payload: {
          heartbeatUrl: "https://hc-ping.example.com/nas-route",
          ntfyAlert: { url: "https://ntfy.example.com", topic: "nas_alerts", token: secretToken },
          webhookUrl: "https://hooks.example.com/nas",
        },
      });
      expect(putRes.statusCode).toBe(200);
      expect(putRes.headers["cache-control"]).toBe("no-store");
      expect(putRes.body).not.toContain(secretToken);
      expect(putRes.json()).toMatchObject({
        synced: true,
        syncNote: null,
        view: {
          active: true,
          trueNasApp: true,
          watchConfig: {
            heartbeatUrl: "https://hc-ping.example.com/nas-route",
            ntfyAlert: { url: "https://ntfy.example.com", topic: "nas_alerts", hasToken: true },
            webhookUrl: "https://hooks.example.com/nas",
          },
        },
      });
      // Settings table holds only the secret reference, never the plaintext token
      const [row] = await db.select().from(settings).where(eq(settings.key, "updater-watch-config"));
      expect(JSON.stringify(row?.value)).not.toContain(secretToken);
      const secretRows = await db.select().from(secrets);
      expect(secretRows.some((r) => r.name === "watch ntfy alert token")).toBe(true);
      // Updater received the decrypted token over the private network
      expect(updaterBodies.at(-1)).toEqual({
        heartbeatUrl: "https://hc-ping.example.com/nas-route",
        ntfyAlert: { url: "https://ntfy.example.com", topic: "nas_alerts", token: secretToken },
        webhookUrl: "https://hooks.example.com/nas",
      });

      // GET /api/release-watch never exposes the token
      const getRes = await built.app.inject({ method: "GET", url: "/api/release-watch", headers: { cookie } });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.body).not.toContain(secretToken);

      // Removing ntfyAlert removes the secret row too
      const delRes = await built.app.inject({
        method: "PUT",
        url: "/api/release-watch/watch-config",
        headers: { cookie },
        payload: { ntfyAlert: null },
      });
      expect(delRes.statusCode).toBe(200);
      expect((await db.select().from(secrets)).some((r) => r.name === "watch ntfy alert token")).toBe(false);
    } finally {
      await built.app.close();
      await closeDb();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
