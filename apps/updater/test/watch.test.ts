// BOS-4040: always-on liveness watchman inside the updater for ready-made images installs.
// Uses FakeDaemon + virtual clock + stubbed proxy probe & HTTP sender: zero real sleeps, zero network I/O.
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { SwapReady } from "../src/spec.js";
import { createUpdaterCoordinator } from "../src/scheduler.js";
import { createServer } from "../src/server.js";
import { runMove } from "../src/move.js";
import { selfUpdate, newGate } from "../src/selfupdate.js";
import { redactEvidence } from "../src/redact.js";
import { httpProbe } from "../src/swap.js";
import {
  checkReadyResponse,
  createWatchman,
  HELD_ON_PURPOSE_WORDS,
  MAX_EVIDENCE_BYTES,
  MAX_RECOVERY_NOTICE_ATTEMPTS,
  NO_CHANNEL_LOG_THROTTLE_MS,
  parseAlertRoute,
  resolveLiveColour,
  WATCH_STOP_GRACE_MAX_SECONDS,
  type HttpSendRequest,
  type ProxyProbeResult,
} from "../src/watch.js";
import { dockerClient, FakeDaemon, LABEL, stateStore, swapConfig, tmpDir } from "./fake-daemon.js";
import { sha } from "./helpers.js";

function makeEnv(over: Record<string, string> = {}) {
  const stateDir = tmpDir("watch");
  const cfg = swapConfig({
    UPDATER_STATE_DIR: stateDir,
    UPDATER_POLL_SECONDS: "1",
    UPDATER_STOP_GRACE_SECONDS: "1",
    ...over,
  }) as SwapReady;
  const fake = new FakeDaemon();
  fake.time = Date.parse("2026-12-09T03:00:00.000Z");
  const db = fake.addPlain("test-db");
  db.healthStatus = "healthy";
  const proxy = fake.addPlain("test-proxy", { [LABEL]: "test", "com.docker.compose.service": "proxy" });
  const docker = dockerClient(fake.transport, {
    installLabel: cfg.installLabel,
    volume: cfg.packVolume,
    network: cfg.network,
    networks: [cfg.network, cfg.swap.frontNetwork, cfg.swap.launcherNetwork, cfg.swap.selfNetwork, ...(cfg.swap.egressNetwork ? [cfg.swap.egressNetwork] : [])],
    volumes: [...cfg.swap.serverMounts, ...cfg.swap.selfMounts].map((m) => m.source),
    socketBind: `${cfg.swap.socketHostPath}:/var/run/docker.sock`,
    composeProject: cfg.swap.composeProject,
  });
  const state = stateStore(stateDir, () => new Date(fake.time).toISOString());
  const sent: HttpSendRequest[] = [];
  let httpStatus: number | ((url: string) => number) = 200;
  let proxyOverride: (() => ProxyProbeResult) | null = null;
  let portClosed = false;
  const probe: typeof fake.probe = async (host) => (portClosed ? null : fake.probe(host));
  const proxyProbe = async (): Promise<ProxyProbeResult> => {
    if (proxyOverride) return proxyOverride();
    if (!proxy.running) return { ok: false, reason: "no response from /api/ready" };
    const r = await probe("server-live");
    if (!r) return { ok: false, reason: "no response from /api/ready" };
    return checkReadyResponse(200, JSON.stringify(r));
  };
  let busy = false;
  let initialReady = true;
  const logs: string[] = [];
  const watch = createWatchman({
    cfg,
    docker,
    state,
    clock: fake.clock,
    probe,
    proxyProbe,
    httpSend: async (req) => {
      sent.push(req);
      return typeof httpStatus === "number" ? httpStatus : httpStatus(req.url);
    },
    isBusy: () => busy,
    initialReady: () => initialReady,
    log: (m) => void logs.push(m),
  });
  return {
    cfg,
    fake,
    db,
    proxy,
    docker,
    state,
    watch,
    sent,
    logs,
    stateDir,
    /** One answer for every request, or an answer by URL (ntfy refuses while the webhook works). */
    setHttpStatus: (s: number | ((url: string) => number)) => void (httpStatus = s),
    /** The server process runs but its port is not open: a slow boot, or a server that crashes on start. */
    setPortClosed: (c: boolean) => void (portClosed = c),
    setProxyOverride: (fn: (() => ProxyProbeResult) | null) => void (proxyOverride = fn),
    setBusy: (b: boolean) => void (busy = b),
    setInitialReady: (r: boolean) => void (initialReady = r),
    advanceMin: (mins = 1) => void (fake.time += mins * 60_000),
  };
}

describe("updater watchman (BOS-4040)", () => {
  test.each(["blue", "green"] as const)("detects exited %s server after 3 misses, captures evidence before start, starts it, and promotes standby trap via SIGUSR2", async (colour) => {
    const t = makeEnv();
    const srv = t.fake.addLive(colour, "0.1.0", { running: false, live: true });
    srv.exitCode = 137;
    srv.oomKilled = true;
    const fakeBearer = ["sample", "bearer", "token", "123"].join("_");
    srv.logs = `fatal: out of memory\nAuthorization: Bearer ${fakeBearer}\n`;
    // Simulate BOS-4025/swap.ts standby trap: updated colour boots in standby on start!
    t.fake.onStart = (name) => {
      if (name === `server-${colour}`) {
        srv.role = "standby";
        srv.healthy = true;
      }
    };

    // Miss 1 and 2: degraded, no container touched yet.
    expect((await t.watch.tick()).state).toBe("degraded");
    t.advanceMin();
    expect((await t.watch.tick()).state).toBe("degraded");
    expect(t.fake.calls.some((c) => c.path.includes("/start"))).toBe(false);

    // Miss 3: evidence saved FIRST, then start + SIGUSR2 promotion -> healthy leader!
    t.advanceMin();
    const st = await t.watch.tick();
    expect(st.state).toBe("healthy");
    expect(st.consecutiveFails).toBe(0);
    expect(st.lastIncident).toMatchObject({ cause: "server_exited", action: "start_server", outcome: "recovered", paged: false });
    expect(t.fake.signals).toEqual([`server-${colour} SIGUSR2`]);

    // Evidence was captured BEFORE container start and secrets were redacted.
    const logIdx = t.fake.calls.findIndex((c) => c.method === "GET" && c.path.includes("/logs?"));
    const startIdx = t.fake.calls.findIndex((c) => c.method === "POST" && c.path.includes("/start"));
    expect(logIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThan(logIdx);
    const evPath = path.join(t.stateDir, "watch-evidence.log");
    expect(existsSync(evPath)).toBe(true);
    expect(statSync(evPath).mode & 0o777).toBe(0o600);
    const evText = readFileSync(evPath, "utf8");
    expect(evText).toContain("exit=137 oom=true");
    expect(evText).toContain("Authorization: [redacted]");
    expect(evText).not.toContain(fakeBearer);
  });

  test("promotes a running server stuck in standby, and refuses promotion if the other colour is already leader (no split-brain)", async () => {
    const t = makeEnv({ UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/bossman" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.role = "standby";
    const green = t.fake.addLive("green", "0.1.0", { running: true, live: false });
    green.role = "leader";

    // Both colours: blue has server-live alias as standby, green is leader -> must refuse!
    await t.watch.tick();
    t.advanceMin();
    await t.watch.tick();
    t.advanceMin();
    const refused = await t.watch.tick();
    expect(refused.state).toBe("down");
    expect(refused.lastIncident).toMatchObject({ cause: "wrong_colour_leading", action: "none", outcome: "alerted", paged: true });
    expect(t.fake.signals).toEqual([]);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.headers?.["Title"]).toBe("Boss Man is down (recovery failed)");

    // Once green steps down, next tick recovers automatically via promote_standby and sends ONE back-up alert!
    green.running = false;
    t.advanceMin();
    const recovered = await t.watch.tick();
    expect(recovered.state).toBe("healthy");
    expect(recovered.lastIncident).toMatchObject({ cause: "stuck_in_standby", action: "promote_standby", outcome: "recovered", paged: true });
    expect(t.fake.signals).toEqual(["server-blue SIGUSR2"]);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.headers?.["Title"]).toBe("Boss Man is back up");
  });

  test("restarts a running but unresponsive server via stop + start (zero /restart endpoint needed)", async () => {
    const t = makeEnv();
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;
    t.fake.onStart = (name) => {
      if (name === "server-blue") {
        blue.healthy = true;
        blue.role = "standby";
      }
    };
    await t.watch.tick();
    t.advanceMin();
    await t.watch.tick();
    t.advanceMin();
    const st = await t.watch.tick();
    expect(st.state).toBe("healthy");
    expect(st.lastIncident).toMatchObject({ cause: "server_unresponsive", action: "restart_server", outcome: "recovered" });
    expect(t.fake.calls.some((c) => c.path.includes("/stop?"))).toBe(true);
    expect(t.fake.calls.some((c) => c.path.includes("/start"))).toBe(true);
    expect(t.fake.calls.some((c) => c.path.includes("/restart"))).toBe(false);
    expect(t.fake.signals).toEqual(["server-blue SIGUSR2"]);
  });

  test("starts a stopped proxy container without restarting a healthy server", async () => {
    const t = makeEnv();
    t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    t.proxy.running = false;
    await t.watch.tick();
    t.advanceMin();
    await t.watch.tick();
    t.advanceMin();
    const st = await t.watch.tick();
    expect(st.state).toBe("healthy");
    expect(st.lastIncident).toMatchObject({ cause: "proxy_stopped", action: "start_proxy", outcome: "recovered" });
    expect(t.proxy.running).toBe(true);
    expect(t.fake.calls.some((c) => c.path.includes("server-blue/stop"))).toBe(false);
  });

  test("sends exactly ONE down alert after 2 failed attempts (never one a minute) and ONE back-up alert when service returns", async () => {
    const fakeNtfyToken = ["tk", "0123456789abcdef0123456789abc"].join("_");
    const t = makeEnv({ UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com", UPDATER_NTFY_ALERT_TOPIC: "bm_alerts", UPDATER_NTFY_ALERT_TOKEN: fakeNtfyToken });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false; // stays unhealthy even after restarts

    // Misses 1 & 2
    await t.watch.tick();
    t.advanceMin();
    await t.watch.tick();
    // Miss 3 -> attempt 1/2 fails, no alert yet
    t.advanceMin();
    const after1 = await t.watch.tick();
    expect(after1.state).toBe("down");
    expect(after1.lastIncident?.outcome).toBe("ongoing");
    expect(t.sent).toHaveLength(0);

    // Miss 4 -> attempt 2/2 fails -> cap reached -> ONE urgent alert sent!
    t.advanceMin();
    const after2 = await t.watch.tick();
    expect(after2.state).toBe("down");
    expect(after2.lastIncident).toMatchObject({ outcome: "alerted", paged: true, alertUndelivered: false });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({
      method: "POST",
      url: "https://ntfy.example.com/bm_alerts",
      headers: { Title: "Boss Man is down (recovery failed)", Priority: "5", Tags: "rotating_light", Authorization: `Bearer ${fakeNtfyToken}` },
    });

    // Subsequent down ticks: NO extra restarts and NO extra alerts!
    const stopsBefore = t.fake.calls.filter((c) => c.path.includes("/stop?")).length;
    for (let i = 0; i < 4; i++) {
      t.advanceMin();
      await t.watch.tick();
    }
    expect(t.fake.calls.filter((c) => c.path.includes("/stop?")).length).toBe(stopsBefore);
    expect(t.sent).toHaveLength(1);

    // Server recovers externally -> ONE back-up notice!
    blue.healthy = true;
    t.advanceMin();
    const back = await t.watch.tick();
    expect(back.state).toBe("healthy");
    expect(back.lastIncident?.outcome).toBe("recovered_externally");
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]).toMatchObject({
      method: "POST",
      url: "https://ntfy.example.com/bm_alerts",
      headers: expect.objectContaining({ Title: "Boss Man is back up", Priority: "3", Tags: "white_check_mark" }),
    });

    // Further healthy ticks: zero extra alerts.
    t.advanceMin();
    await t.watch.tick();
    expect(t.sent).toHaveLength(2);
  });

  test("enforces rolling 24-hour daily restart cap (WATCH_MAX_DAILY=3) and prunes entries older than 24h", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "2", UPDATER_WATCH_MAX_DAILY: "3", UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/t" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: false, live: true });
    t.fake.onStart = () => {
      blue.healthy = true;
      blue.role = "leader";
    };

    // 3 separate crashes recover automatically (3/3 daily budget used)
    for (let i = 0; i < 3; i++) {
      blue.running = false;
      t.advanceMin();
      expect((await t.watch.tick()).state).toBe("healthy");
    }
    expect(t.sent).toHaveLength(0);

    // 4th crash within 24h: MUST NOT restart, alerts immediately with restart cap reached
    blue.running = false;
    const startsBefore = t.fake.calls.filter((c) => c.path.includes("/start")).length;
    t.advanceMin();
    const capped = await t.watch.tick();
    expect(capped.state).toBe("down");
    expect(t.fake.calls.filter((c) => c.path.includes("/start")).length).toBe(startsBefore);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.headers?.["Title"]).toBe("Boss Man is down (restart cap reached)");

    // Bring up, then advance 25 hours so old restarts prune -> next crash recovers again!
    blue.running = true;
    t.advanceMin();
    await t.watch.tick();
    t.fake.time += 25 * 3_600_000;
    blue.running = false;
    expect((await t.watch.tick()).state).toBe("healthy");
  });

  test("retries undelivered down alerts on the next tick without re-running recovery", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "1", UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/t" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;
    t.setHttpStatus(500);

    const first = await t.watch.tick();
    expect(first.lastIncident).toMatchObject({ outcome: "alert_failed", paged: false, alertUndelivered: true });
    expect(t.sent).toHaveLength(1);
    const stopsAfterFirst = t.fake.calls.filter((c) => c.path.includes("/stop?")).length;
    expect(stopsAfterFirst).toBe(1);

    // Next tick: ntfy is back (200) -> retries alert WITHOUT another restart
    t.setHttpStatus(200);
    t.advanceMin();
    const second = await t.watch.tick();
    expect(second.lastIncident).toMatchObject({ outcome: "alerted", paged: true, alertUndelivered: false });
    expect(t.fake.calls.filter((c) => c.path.includes("/stop?")).length).toBe(stopsAfterFirst);
    expect(t.sent).toHaveLength(2);

    // Tick after that: already paged -> silent
    t.advanceMin();
    await t.watch.tick();
    expect(t.sent).toHaveLength(2);
  });

  test("stands aside during updates, colour switches, soaking, rollbacks, busy settle, and initial firstStart", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/t" });
    t.fake.addLive("blue", "0.1.0", { running: false, live: true });

    for (const stage of ["verifying", "pulling", "installing-pack", "backing-up", "migrating", "starting-colour", "handing-over", "flipping", "soaking", "stopping-old", "updating-updater"] as const) {
      t.state.update({ stage });
      const st = await t.watch.tick();
      expect(st.state).toBe("degraded");
      expect(st.consecutiveFails).toBe(0);
    }

    t.state.update({ stage: "idle" });
    t.setBusy(true);
    expect((await t.watch.tick()).consecutiveFails).toBe(0);
    t.setBusy(false);

    t.setInitialReady(false);
    expect((await t.watch.tick()).consecutiveFails).toBe(0);
    expect(t.fake.calls.some((c) => c.path.includes("/start"))).toBe(false);
    expect(t.sent).toHaveLength(0);
  });

  test("does NOT restart the server when the database is unhealthy, alerts once, then recovers automatically once DB returns healthy", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/t" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: false, live: true });
    t.db.healthStatus = "unhealthy";
    t.fake.onStart = () => {
      blue.healthy = true;
      blue.role = "leader";
    };

    const down = await t.watch.tick();
    expect(down.state).toBe("down");
    expect(down.lastIncident).toMatchObject({ cause: "db_unhealthy", action: "none", outcome: "alerted", paged: true });
    expect(t.fake.calls.some((c) => c.path.includes("/start") || c.path.includes("/stop"))).toBe(false);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.headers?.["Title"]).toBe("Boss Man is down (database unhealthy)");

    // Still unhealthy next minute: stays quiet (no second alert, no restart)
    t.advanceMin();
    await t.watch.tick();
    expect(t.sent).toHaveLength(1);
    expect(t.fake.calls.some((c) => c.path.includes("/start"))).toBe(false);

    // Database recovers while server is still exited -> bounded recovery runs, sends ONE back-up notice!
    t.db.healthStatus = "healthy";
    t.advanceMin();
    const rec = await t.watch.tick();
    expect(rec.state).toBe("healthy");
    expect(rec.lastIncident).toMatchObject({ cause: "server_exited", action: "start_server", outcome: "recovered", paged: true });
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.headers?.["Title"]).toBe("Boss Man is back up");
  });

  test("caps evidence files at 256 KiB and rotates watch-evidence.log to watch-evidence.prev.log", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "0" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;
    // > 300 KiB of logs with sensitive strings
    blue.logs = Array.from({ length: 1500 }, (_, i) => `line-${i} password=mysecret ghp_abcdef1234567890 https://alice:pass@example.com/x ${"x".repeat(250)}`).join("\n");

    await t.watch.tick();
    const evPath = path.join(t.stateDir, "watch-evidence.log");
    const prevPath = path.join(t.stateDir, "watch-evidence.prev.log");
    expect(statSync(evPath).size).toBeLessThanOrEqual(MAX_EVIDENCE_BYTES);
    const ev1 = readFileSync(evPath, "utf8");
    expect(ev1).not.toContain("mysecret");
    expect(ev1).not.toContain("ghp_abcdef1234567890");
    expect(ev1).not.toContain("alice:pass");

    // Second outage rotates the prior file to .prev.log
    blue.healthy = true;
    t.advanceMin();
    await t.watch.tick();
    blue.healthy = false;
    t.advanceMin();
    await t.watch.tick();
    expect(existsSync(prevPath)).toBe(true);
    expect(statSync(prevPath).size).toBeLessThanOrEqual(MAX_EVIDENCE_BYTES);
    expect(statSync(prevPath).mode & 0o777).toBe(0o600);
  });

  test("pings HEARTBEAT_URL only on healthy leader ticks and respects WATCH_ENABLED=0", async () => {
    const t = makeEnv({ UPDATER_HEARTBEAT_URL: "https://hc-ping.example.com/check-1" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });

    expect((await t.watch.tick()).heartbeatConfigured).toBe(true);
    expect(t.sent).toEqual([{ method: "GET", url: "https://hc-ping.example.com/check-1", timeoutMs: 5_000 }]);

    // Down tick: NO heartbeat ping
    blue.healthy = false;
    t.advanceMin();
    await t.watch.tick();
    expect(t.sent).toHaveLength(1);

    // WATCH_ENABLED=0: paused, zero probes or pings
    const disabled = makeEnv({ UPDATER_WATCH_ENABLED: "0", UPDATER_HEARTBEAT_URL: "https://hc-ping.example.com/check-2" });
    const st = await disabled.watch.tick();
    expect(st.enabled).toBe(false);
    expect(st.state).toBe("paused");
    expect(disabled.sent).toEqual([]);
  });

  test("PUT /watch/alert-route authenticates, validates, persists mode 0600, never exposes token in GET /status, and delivers synced ntfy alerts", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "0" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;
    const KEY = "updater-secret-key";
    const srv = createServer({ cfg: t.cfg, docker: t.docker, state: t.state, watch: t.watch }, KEY);
    await new Promise<void>((r) => srv.server.listen(0, "127.0.0.1", r));
    const port = (srv.server.address() as AddressInfo).port;
    const req = (method: string, reqPath: string, body?: string, auth: string | null = `Bearer ${KEY}`) =>
      new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const headers: Record<string, string> = {};
        if (auth) headers["authorization"] = auth;
        if (body !== undefined) headers["content-type"] = "application/json";
        const r = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }));
        });
        r.on("error", reject);
        if (body !== undefined) r.write(body);
        r.end();
      });

    try {
      // Auth & method & validation checks
      expect((await req("PUT", "/watch/alert-route", JSON.stringify({ ntfy: null }), null)).status).toBe(401);
      expect((await req("POST", "/watch/alert-route", JSON.stringify({ ntfy: null }))).status).toBe(405);
      expect((await req("PUT", "/watch/alert-route?x=1", JSON.stringify({ ntfy: null }))).status).toBe(400);
      expect((await req("PUT", "/watch/alert-route", JSON.stringify({ ntfy: { url: "https://user:pass@ntfy.example.com", topic: "abc", token: null } }))).status).toBe(400);
      expect((await req("PUT", "/watch/alert-route", JSON.stringify({ ntfy: { url: "http://ntfy:80", topic: "bad topic!", token: null } }))).status).toBe(400);

      // Save bundled ntfy route
      const syncedToken = ["tk", "fake", "sync", "token"].join("_");
      const saved = await req("PUT", "/watch/alert-route", JSON.stringify({ ntfy: { url: "http://ntfy:80", topic: "bossman_live", token: syncedToken } }));
      expect(saved).toEqual({ status: 200, json: { ok: true, alertChannel: "ntfy_local" } });

      // Mode 0600 persisted file; GET /status never exposes token
      const ntfyFile = path.join(t.stateDir, "watch-ntfy.json");
      expect(statSync(ntfyFile).mode & 0o777).toBe(0o600);
      const stRes = await req("GET", "/status");
      expect(stRes.status).toBe(200);
      expect(JSON.stringify(stRes.json)).not.toContain(syncedToken);
      expect(stRes.json["watch"]).toMatchObject({ alertChannel: "ntfy_local", enabled: true });

      // Watchman uses the synced route when down
      await t.watch.tick();
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]).toMatchObject({
        method: "POST",
        url: "http://ntfy:80/bossman_live",
        headers: expect.objectContaining({ Authorization: `Bearer ${syncedToken}`, Priority: "5" }),
      });

      // Clearing route removes file and resets alertChannel to none
      const cleared = await req("PUT", "/watch/alert-route", JSON.stringify({ ntfy: null }));
      expect(cleared).toEqual({ status: 200, json: { ok: true, alertChannel: "none" } });
      expect(existsSync(ntfyFile)).toBe(false);
    } finally {
      await new Promise<void>((r) => srv.server.close(() => r()));
    }
  });

  test("selfUpdate connects updater-next to egressNetwork when configured", async () => {
    const t = makeEnv({ UPDATER_EGRESS_NETWORK: "boss-man_egress" });
    t.fake.addPlain("updater", { [LABEL]: "test" }, `ghcr.io/leonfinn/boss-man-updater@${sha("1")}`);
    const gate = newGate();
    const release = {
      version: "0.2.0",
      commit: "a".repeat(40),
      registries: ["ghcr.io/leonfinn"],
      images: {
        "boss-man-updater": { name: "boss-man-updater" as const, digest: sha("2"), platformDigest: sha("2") },
      },
      missing: [],
      packHash: null,
      installLayout: 1,
    };
    t.fake.onStart = (name) => {
      if (name !== "updater-next") return;
      void (async () => {
        for (let i = 0; i < 1000 && !gate.expecting; i++) await new Promise((r) => setImmediate(r));
        await gate.expecting?.run().catch(() => undefined);
      })();
    };
    const out = await selfUpdate({ cfg: t.cfg, docker: t.docker, state: t.state, gate }, release, null);
    expect(out).toBe("handed-over");
    expect(t.fake.calls.some((c) => c.method === "POST" && c.path === "/networks/boss-man_egress/connect")).toBe(true);
  });

  test("BOS-4610: selfUpdate keeps an unread end-of-release report and appends the updater-updated line", async () => {
    const t = makeEnv();
    t.fake.addPlain("updater", { [LABEL]: "test" }, `ghcr.io/leonfinn/boss-man-updater@${sha("1")}`);
    const priorText = "Updated to 0.2.0. The launcher is still waiting to move.";
    t.state.update({ report: { level: "problem", text: priorText, at: "2026-12-09T02:59:00.000Z", acknowledged: false } });
    const gate = newGate();
    const release = {
      version: "0.2.0",
      commit: "a".repeat(40),
      registries: ["ghcr.io/leonfinn"],
      images: { "boss-man-updater": { name: "boss-man-updater" as const, digest: sha("2"), platformDigest: sha("2") } },
      missing: [],
      packHash: null,
      installLayout: 1,
    };
    t.fake.onStart = (name) => {
      if (name !== "updater-next") return;
      void (async () => {
        for (let i = 0; i < 1000 && !gate.expecting; i++) await new Promise((r) => setImmediate(r));
        await gate.expecting?.run().catch(() => undefined);
      })();
    };
    expect(await selfUpdate({ cfg: t.cfg, docker: t.docker, state: t.state, gate }, release, null)).toBe("handed-over");
    expect(t.state.get().stage).toBe("idle");
    expect(t.state.get().report).toMatchObject({ level: "problem", acknowledged: false });
    expect(t.state.get().report?.text).toContain(priorText);
    expect(t.state.get().report?.text).toContain("The updater itself was updated to 0.2.0.");
  });

  test("helpers: redactEvidence, parseAlertRoute, and resolveLiveColour handle edge cases", () => {
    const fakeNtfy = ["tk", "abcdefghijklmnopqrstuvwxyz123"].join("_");
    expect(redactEvidence(`Bearer abc123 token=xyz ${fakeNtfy} https://u:p@example.com/a`)).toBe(
      "Bearer [redacted] token=[redacted] [redacted] https://[redacted]@example.com/a",
    );
    expect(() => parseAlertRoute([])).toThrow(/JSON object/);
    expect(() => parseAlertRoute({ ntfy: null, extra: 1 })).toThrow(/only the ntfy/);
    expect(resolveLiveColour({}, "test_front", "blue")).toBeNull();
  });

  // ---- BOS-4180 + BOS-4212 hardening tests ----

  test("BOS-4180: retries failed back-up notice on subsequent healthy ticks (persisted across restart, bounded to 10 attempts)", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "0", UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/t" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;

    // Down alert succeeds
    await t.watch.tick();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.headers?.["Title"]).toBe("Boss Man is down (restart cap reached)");

    // Server comes back up while ntfy fails (500) -> back-up notice is persisted and retried on subsequent healthy ticks
    blue.healthy = true;
    t.setHttpStatus(500);
    t.advanceMin();
    expect((await t.watch.tick()).state).toBe("healthy");
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.headers?.["Title"]).toBe("Boss Man is back up");

    // Simulate updater restart reading persisted watch-state.json: still retries on next healthy tick
    const sent2: HttpSendRequest[] = [];
    let status2 = 500;
    const watchAfterRestart = createWatchman({
      cfg: t.cfg,
      docker: t.docker,
      state: t.state,
      clock: t.fake.clock,
      probe: t.fake.probe,
      proxyProbe: async () => ({ ok: true }),
      httpSend: async (req) => {
        sent2.push(req);
        return status2;
      },
      log: () => undefined,
    });

    t.advanceMin();
    await watchAfterRestart.tick();
    expect(sent2).toHaveLength(1);
    expect(sent2[0]!.headers?.["Title"]).toBe("Boss Man is back up");

    // Now ntfy succeeds (200) -> delivered once, stops retrying
    status2 = 200;
    t.advanceMin();
    await watchAfterRestart.tick();
    expect(sent2).toHaveLength(2);
    t.advanceMin();
    await watchAfterRestart.tick();
    expect(sent2).toHaveLength(2);

    // Bounded cap: if back-up notice keeps failing, stops after MAX_RECOVERY_NOTICE_ATTEMPTS (10)
    const b = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "0", UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/t" });
    const srv = b.fake.addLive("blue", "0.1.0", { running: true, live: true });
    srv.healthy = false;
    await b.watch.tick();
    expect(b.sent).toHaveLength(1);
    srv.healthy = true;
    b.setHttpStatus(500);
    for (let i = 0; i < MAX_RECOVERY_NOTICE_ATTEMPTS + 4; i++) {
      b.advanceMin();
      await b.watch.tick();
    }
    const backUpAttempts = b.sent.filter((r) => r.headers?.["Title"] === "Boss Man is back up");
    expect(backUpAttempts).toHaveLength(MAX_RECOVERY_NOTICE_ATTEMPTS);
  });

  test("BOS-4180: a move that begins mid-recovery stops it before the next stop or promote, and never between a stop and its start", async () => {
    // 1. Update begins right before docker.stop -> abort before stop or start
    const t1 = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1" });
    const blue1 = t1.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue1.healthy = false;
    const origProbe = t1.fake.probe;
    const w1 = createWatchman({
      cfg: t1.cfg,
      docker: t1.docker,
      state: t1.state,
      clock: t1.fake.clock,
      probe: async (host) => {
        // Flip state into an active update right when direct probe runs inside doRecovery
        t1.state.update({ stage: "pulling" });
        return origProbe(host);
      },
      proxyProbe: async () => ({ ok: false, reason: "HTTP 503 from /api/ready" }),
      httpSend: async () => 200,
      log: () => undefined,
    });
    const st1 = await w1.tick();
    expect(st1.state).toBe("degraded");
    expect(t1.fake.calls.some((c) => c.path.includes("/stop") || c.path.includes("/start"))).toBe(false);

    // 2. Update begins between docker.stop and docker.start -> the server is started again, then the watch lets go, and the attempt counts
    const t2 = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1" });
    const blue2 = t2.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue2.healthy = false;
    t2.fake.failCall = (c) => {
      if (c.method === "POST" && c.path.includes("/stop?")) t2.state.update({ stage: "pulling" });
      return undefined;
    };
    const st2 = await t2.watch.tick();
    expect(st2.state).toBe("degraded");
    expect(t2.fake.calls.filter((c) => /\/(stop\?|start$)/.test(c.path)).map((c) => c.path.replace(/\?.*/, ""))).toEqual([
      "/containers/server-blue/stop",
      "/containers/server-blue/start",
    ]);
    expect(blue2.running).toBe(true);
    expect(st2.lastIncident).toMatchObject({ cause: "server_unresponsive", action: "restart_server" });
    const kept = JSON.parse(readFileSync(path.join(t2.stateDir, "watch-state.json"), "utf8")) as { activeAttempts: number; restarts: number[] };
    expect(kept.activeAttempts).toBe(1);
    expect(kept.restarts).toHaveLength(1);

    // 3. Update begins before SIGUSR2 promotion -> abort before signal
    const t3 = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1" });
    const blue3 = t3.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue3.role = "standby";
    let calls3 = 0;
    const w3 = createWatchman({
      cfg: t3.cfg,
      docker: t3.docker,
      state: t3.state,
      clock: t3.fake.clock,
      probe: async (host) => {
        calls3 += 1;
        if (calls3 === 2) t3.state.update({ stage: "pulling" }); // flips after checking other colour, right before SIGUSR2
        return t3.fake.probe(host);
      },
      proxyProbe: async () => ({ ok: false, reason: "server answered in standby mode instead of leader" }),
      httpSend: async () => 200,
      log: () => undefined,
    });
    const st3 = await w3.tick();
    expect(st3.state).toBe("degraded");
    expect(t3.fake.signals).toEqual([]);
  });

  test("BOS-4180: throttles repeated no-channel alert logs to once per outage / 30 minutes and resets on recovery", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "0" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;

    // 25 consecutive down ticks (25 minutes) with channel=none -> logged only ONCE
    for (let i = 0; i < 25; i++) {
      await t.watch.tick();
      t.advanceMin();
    }
    const noChannelLogs1 = t.logs.filter((l) => l.includes("channel=none"));
    expect(noChannelLogs1).toHaveLength(1);

    // Advance past 30-minute throttle window -> logs one more time
    t.fake.time += NO_CHANNEL_LOG_THROTTLE_MS;
    await t.watch.tick();
    const noChannelLogs2 = t.logs.filter((l) => l.includes("channel=none"));
    expect(noChannelLogs2).toHaveLength(2);

    // Recover -> throttle resets so a new outage logs immediately
    blue.healthy = true;
    t.advanceMin();
    await t.watch.tick();
    blue.healthy = false;
    t.advanceMin();
    await t.watch.tick();
    const noChannelLogs3 = t.logs.filter((l) => l.includes("channel=none"));
    expect(noChannelLogs3).toHaveLength(3);
  });

  test("BOS-4180: alertDeliveryProved stays false until 2xx delivery, survives idempotent re-sync, and resets on route change or clear", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "0" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;

    t.watch.setAlertRoute({ ntfy: { url: "http://ntfy:80", topic: "topic_a", token: "tok_a" } });
    expect(t.watch.status().alertDeliveryProved).toBe(false);

    // Failed delivery (500) keeps alertDeliveryProved false
    t.setHttpStatus(500);
    await t.watch.tick();
    expect(t.watch.status().alertDeliveryProved).toBe(false);

    // Successful 2xx delivery flips alertDeliveryProved to true
    t.setHttpStatus(200);
    t.advanceMin();
    await t.watch.tick();
    expect(t.watch.status().alertDeliveryProved).toBe(true);

    // Idempotent re-sync of the exact same route preserves alertDeliveryProved: true
    t.watch.setAlertRoute({ ntfy: { url: "http://ntfy:80", topic: "topic_a", token: "tok_a" } });
    expect(t.watch.status().alertDeliveryProved).toBe(true);

    // Rotating token or changing topic resets alertDeliveryProved to false
    t.watch.setAlertRoute({ ntfy: { url: "http://ntfy:80", topic: "topic_a", token: "tok_rotated" } });
    expect(t.watch.status().alertDeliveryProved).toBe(false);

    // Re-prove and then clear -> resets to false
    blue.healthy = true;
    t.advanceMin();
    await t.watch.tick();
    expect(t.watch.status().alertDeliveryProved).toBe(true);
    t.watch.setAlertRoute({ ntfy: null });
    expect(t.watch.status().alertDeliveryProved).toBe(false);
  });

  test("BOS-4180: a webhook that works never proves the ntfy route Settings shows, and the owner is told only once", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "0", UPDATER_WEBHOOK_URL: "https://hooks.example.com/a" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;
    t.watch.setAlertRoute({ ntfy: { url: "http://ntfy:80", topic: "topic_a", token: "tok_a" } });
    t.setHttpStatus((url) => (url.startsWith("https://hooks.example.com/") ? 200 : 403));

    // ntfy refuses the down alert, the webhook takes it: told, so not sent again, but ntfy is not proved.
    expect(await t.watch.tick()).toMatchObject({ alertChannel: "ntfy_local", alertDeliveryProved: false, lastIncident: { paged: true } });
    t.advanceMin();
    await t.watch.tick();
    expect(t.sent.map((r) => r.url)).toEqual(["http://ntfy:80/topic_a", "https://hooks.example.com/a"]);

    // The back-up notice goes the same way: one round, no retry, still not proved.
    blue.healthy = true;
    for (let i = 0; i < 3; i++) {
      t.advanceMin();
      expect(await t.watch.tick()).toMatchObject({ state: "healthy", alertDeliveryProved: false });
    }
    expect(t.sent).toHaveLength(4);

    // Once ntfy itself answers 2xx it is proved, and a later refusal takes the proof back.
    t.setHttpStatus(200);
    blue.healthy = false;
    t.advanceMin();
    expect((await t.watch.tick()).alertDeliveryProved).toBe(true);
    t.setHttpStatus((url) => (url.startsWith("https://hooks.example.com/") ? 200 : 403));
    blue.healthy = true;
    t.advanceMin();
    expect((await t.watch.tick()).alertDeliveryProved).toBe(false);
  });

  test("BOS-4180: a webhook-only install stays proved while the server sends its empty ntfy route again every 5 minutes", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "0", UPDATER_WEBHOOK_URL: "https://hooks.example.com/a" });
    t.fake.addLive("blue", "0.1.0", { running: true, live: true }).healthy = false;
    expect(await t.watch.tick()).toMatchObject({ alertChannel: "webhook", alertDeliveryProved: true });
    t.watch.setAlertRoute({ ntfy: null });
    t.watch.setAlertRoute({ ntfy: null });
    expect(t.watch.status()).toMatchObject({ alertChannel: "webhook", alertDeliveryProved: true });

    // A new ntfy route becomes the shown channel and starts unproved.
    t.watch.setAlertRoute({ ntfy: { url: "http://ntfy:80", topic: "topic_a", token: null } });
    expect(t.watch.status()).toMatchObject({ alertChannel: "ntfy_local", alertDeliveryProved: false });
  });

  test("BOS-4180: a server that crashes on every start gets the usual two restarts, then one alert that names them", async () => {
    const t = makeEnv({ UPDATER_READY_SECONDS: "120", UPDATER_WATCH_RECOVERY_WAIT_SECONDS: "45", UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/t" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    t.setPortClosed(true);
    // Docker's restart policy starts it again every few seconds, so every look finds it running and only just started.
    t.fake.failCall = () => {
      blue.startedAt = new Date(t.fake.time - 3_000).toISOString();
      return undefined;
    };
    const starts = () => t.fake.calls.filter((c) => c.path.endsWith("/start")).length;

    let minutes = 0;
    for (; minutes < 20 && t.sent.length === 0; minutes++) {
      await t.watch.tick();
      t.advanceMin();
    }
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.headers?.["Title"]).toBe("Boss Man is down (recovery failed)");
    expect(t.sent[0]!.body).toContain("tried: restart_server, 2/2 attempts");
    expect(starts()).toBe(2);
    expect(t.watch.status().lastIncident).toMatchObject({ action: "restart_server", outcome: "alerted", paged: true });

    // Five more hours of the same: no further restart, no second alert, and the record keeps what was tried.
    for (let i = 0; i < 300; i++) {
      t.advanceMin();
      await t.watch.tick();
    }
    expect(t.sent).toHaveLength(1);
    expect(starts()).toBe(2);
    expect(t.watch.status().lastIncident).toMatchObject({ action: "restart_server", outcome: "alerted" });
  });

  test("BOS-4180: waiting for a slow boot is not an attempt, and a stopped proxy started on the way counts as one", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_READY_SECONDS: "120", UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/t" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.startedAt = new Date(t.fake.time - 10_000).toISOString();
    t.setPortClosed(true);
    t.proxy.running = false;
    const attempts = () => (JSON.parse(readFileSync(path.join(t.stateDir, "watch-state.json"), "utf8")) as { activeAttempts: number }).activeAttempts;

    expect((await t.watch.tick()).lastIncident).toMatchObject({ cause: "proxy_stopped", action: "start_proxy", outcome: "ongoing" });
    expect(attempts()).toBe(1);
    // Next look: the proxy runs, the server is still inside its boot time. Nothing is touched, so nothing is counted.
    await t.watch.tick();
    expect(attempts()).toBe(1);
    expect(t.fake.calls.some((c) => c.path.includes("/stop?"))).toBe(false);
    t.setPortClosed(false);
    expect((await t.watch.tick()).state).toBe("healthy");
    expect(t.sent).toHaveLength(0);
  });

  test("BOS-4180: a standby server that stays standby after its signal is signalled once per attempt, not twice", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "1" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.role = "standby";
    // The signal arrives and changes nothing.
    t.fake.failCall = (c) => {
      if (!c.path.includes("/kill?")) return undefined;
      t.fake.signals.push(c.path);
      return { status: 204, body: Buffer.alloc(0) };
    };
    expect((await t.watch.tick()).lastIncident).toMatchObject({ cause: "stuck_in_standby", action: "promote_standby" });
    expect(t.fake.signals).toEqual(["/containers/server-blue/kill?signal=SIGUSR2"]);
  });

  test("BOS-4180: a hung server is given less time to stop than the updater waits for Docker, so it is always started again", async () => {
    // Docker answers a stop only when it is over, and the updater drops any Docker call after 60 s.
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_STOP_GRACE_SECONDS: "60" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;
    t.fake.onStart = () => void (blue.healthy = true);
    expect((await t.watch.tick()).state).toBe("healthy");
    const stop = t.fake.calls.find((c) => c.path.includes("/stop?"))!;
    expect(stop.path).toBe(`/containers/server-blue/stop?t=${WATCH_STOP_GRACE_MAX_SECONDS}`);
    expect(WATCH_STOP_GRACE_MAX_SECONDS).toBeLessThan(60);
  });

  test("BOS-4180: hides a secret that runs past the 300-character cut of an evidence line", async () => {
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1", UPDATER_WATCH_MAX_ATTEMPTS: "0" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    blue.healthy = false;
    // The @ that shows these are credentials sits past character 300, so a line cut first looks harmless.
    const url = `postgres://bossman:${"dbpw".repeat(10)}@db:5432/bossman`;
    blue.logs = `${"x".repeat(270)} ${url}\n`;
    await t.watch.tick();
    const text = readFileSync(path.join(t.stateDir, "watch-evidence.log"), "utf8");
    expect(text).toContain("x".repeat(270));
    expect(text).not.toContain("dbpw");
  });

  test("BOS-4180: exposes tolerant configWarnings in GET /status without crashing startup", async () => {
    const t = makeEnv({ UPDATER_HEARTBEAT_URL: "ftp://bad.example.com/secret_hb_123" });
    const st = t.watch.status();
    expect(st.enabled).toBe(true);
    expect(st.heartbeatConfigured).toBe(false);
    expect(st.configWarnings).toHaveLength(1);
    expect(st.configWarnings![0]).toContain("HEARTBEAT_URL");
    expect(st.configWarnings![0]).not.toContain("secret_hb_123");
  });

  test("BOS-4212 #2: slow-booting server is not killed a second time or falsely paged 'recovery failed' during boot grace window", async () => {
    const t = makeEnv({
      UPDATER_WATCH_DOWN_TICKS: "1",
      UPDATER_WATCH_RECOVERY_WAIT_SECONDS: "45",
      UPDATER_READY_SECONDS: "120",
      UPDATER_WATCH_MAX_ATTEMPTS: "1",
      UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/t",
    });
    const blue = t.fake.addLive("blue", "0.1.0", { running: false, live: true });
    let startedAt = 0;
    t.fake.onStart = (name) => {
      if (name === "server-blue") {
        startedAt = t.fake.time;
        blue.role = "standby";
      }
    };
    // Simulate a slow boot: port 3100 is closed (probe returns null) for 75 seconds after start, then answers standby
    const slowProbe = async (host: string) => {
      if (!blue.running) return null;
      if (t.fake.time - startedAt < 75_000) return null;
      return t.fake.probe(host);
    };
    const slowProxyProbe = async (): Promise<ProxyProbeResult> => {
      const r = await slowProbe("server-blue-front");
      if (!r) return { ok: false, reason: "no response from /api/ready" };
      if (r.ok && r.role === "leader") return { ok: true };
      return { ok: false, reason: "server answered in standby mode instead of leader" };
    };
    const watch = createWatchman({
      cfg: t.cfg,
      docker: t.docker,
      state: t.state,
      clock: t.fake.clock,
      probe: slowProbe,
      proxyProbe: slowProxyProbe,
      httpSend: async (req) => {
        t.sent.push(req);
        return 200;
      },
      log: () => undefined,
    });

    // Tick 1: starts server-blue, waits 45 s (still booting, port not open yet -> stillBooting, NO false "recovery failed" page!)
    const afterStart = await watch.tick();
    expect(afterStart.state).toBe("degraded");
    expect(t.sent).toHaveLength(0);
    expect(t.fake.calls.filter((c) => c.path.includes("/start"))).toHaveLength(1);
    expect(t.fake.calls.filter((c) => c.path.includes("/stop"))).toHaveLength(0);

    // Tick 2 (15 s later, T=60s): waits remaining boot time, at T=75s port opens in standby -> promotes via SIGUSR2 -> healthy!
    t.fake.time += 15_000;
    const recovered = await watch.tick();
    expect(recovered.state).toBe("healthy");
    expect(t.fake.calls.filter((c) => c.path.includes("/stop"))).toHaveLength(0);
    expect(t.fake.calls.filter((c) => c.path.includes("/start"))).toHaveLength(1);
    expect(t.fake.signals).toEqual(["server-blue SIGUSR2"]);
    expect(t.sent).toHaveLength(0);
  });

  test("BOS-4212 #3: redactEvidence strips JSON-shaped secret fields and credentials in any URL scheme", () => {
    const sample = [
      '{"level":"info","token":"superSecretTok","api_key": "k_12345","password":"pw1","private_key":"pem-body"}',
      "{'access_token': 'val_tok_99', 'passwd': 'pw2', 'secretKey': 'sk_val'}",
      "DATABASE_URL=postgres://bossman:dbpw99@db:5432/bossman",
      "postgresql://admin:pgsec1@pg.example.com:5432/app",
      "redis://:redispass@cache.example.com:6379/0",
      "rediss://user:rpass@cache.example.com:6380",
      "amqp://guest:guestpw@mq.example.com:5672/",
    ].join("\n");
    const out = redactEvidence(sample);
    expect(out).toContain('"level":"info"');
    expect(out).toContain('"token":"[redacted]"');
    expect(out).toContain('"api_key": "[redacted]"');
    expect(out).toContain('"password":"[redacted]"');
    expect(out).toContain('"private_key":"[redacted]"');
    expect(out).toContain("'access_token': '[redacted]'");
    expect(out).toContain("'passwd': '[redacted]'");
    expect(out).toContain("'secretKey': '[redacted]'");
    expect(out).toContain("postgres://[redacted]@db:5432/bossman");
    expect(out).toContain("postgresql://[redacted]@pg.example.com:5432/app");
    expect(out).toContain("redis://[redacted]@cache.example.com:6379/0");
    expect(out).toContain("rediss://[redacted]@cache.example.com:6380");
    expect(out).toContain("amqp://[redacted]@mq.example.com:5672/");
    for (const secret of ["superSecretTok", "k_12345", "pw1", "pem-body", "val_tok_99", "pw2", "sk_val", "dbpw99", "pgsec1", "redispass", "rpass", "guestpw"]) {
      expect(out).not.toContain(secret);
    }
  });

  test("BOS-4212 #4: coordinator and runMove enforce mutual exclusion with watchman recovery in both directions", async () => {
    const events: string[] = [];
    const t = makeEnv({ UPDATER_WATCH_DOWN_TICKS: "1" });
    const blue = t.fake.addLive("blue", "0.1.0", { running: false, live: true });
    blue.healthy = false;

    const gate: { watchSleep: (() => void) | null; moveWatch: (() => void) | null } = { watchSleep: null, moveWatch: null };
    let resolveWatchSleepStarted!: () => void;
    const watchSleepStarted = new Promise<void>((resolve) => {
      resolveWatchSleepStarted = resolve;
    });
    const clock = {
      now: () => t.fake.time,
      sleep: async (ms: number) => {
        t.fake.time += ms;
        events.push("watch:sleeping");
        resolveWatchSleepStarted();
        await new Promise<void>((r) => {
          gate.watchSleep = r;
        });
        events.push("watch:resumed");
      },
    };
    let answering = false;
    const starts = () => t.fake.calls.filter((c) => c.path.endsWith("/start")).length;
    let coord!: ReturnType<typeof createUpdaterCoordinator>;
    const watch = createWatchman({
      cfg: t.cfg,
      docker: t.docker,
      state: t.state,
      clock,
      probe: t.fake.probe,
      proxyProbe: async () => (answering ? { ok: true } : { ok: false, reason: "no response from /api/ready" }),
      httpSend: async () => 200,
      isBusy: () => coord.isBusy(),
      initialReady: () => coord.isInitialReady(),
      log: () => undefined,
    });
    coord = createUpdaterCoordinator({
      watch,
      initialReady: true,
      runSettle: async () => {
        events.push("settle:start");
        expect(watch.isRecovering()).toBe(false);
        // Watch tick fired while settle is running stands aside without starting recovery
        answering = false;
        expect(await coord.watchTick()).toBeUndefined();
        expect(watch.status()).toMatchObject({ state: "degraded", consecutiveFails: 0 });
        expect(starts()).toBe(1);
        events.push("settle:end");
      },
    });

    // Start watch recovery first, then trigger settle while watch is paused mid-recovery
    const watchP = coord.watchTick();
    await watchSleepStarted;
    expect(watch.isRecovering()).toBe(true);
    const settleP = coord.settle(false);
    // Settle must wait for watch.waitIdle() before running runSettle
    await Promise.resolve();
    expect(events).not.toContain("settle:start");
    expect(coord.isBusy()).toBe(true);
    // The waiting settle does not cut the recovery short: it runs on until the server leads again, and is counted.
    answering = true;
    gate.watchSleep?.();
    await Promise.all([watchP, settleP]);
    expect(events).toEqual(["watch:sleeping", "watch:resumed", "settle:start", "settle:end"]);
    expect(watch.status().lastIncident).toMatchObject({ cause: "server_exited", action: "start_server", outcome: "recovered" });
    expect((JSON.parse(readFileSync(path.join(t.stateDir, "watch-state.json"), "utf8")) as { restarts: number[] }).restarts).toHaveLength(1);

    // Also verify runMove awaits watch.waitIdle() after state.begin() sets stage into RUNNING_STAGES
    const moveEvents: string[] = [];
    let resolveWaitIdleEntered!: () => void;
    const waitIdleEntered = new Promise<void>((resolve) => {
      resolveWaitIdleEntered = resolve;
    });
    const fakeWatch = {
      ...t.watch,
      waitIdle: async () => {
        moveEvents.push("move:waitIdle:start");
        resolveWaitIdleEntered();
        await new Promise<void>((r) => {
          gate.moveWatch = r;
        });
        moveEvents.push("move:waitIdle:done");
      },
    };
    t.state.begin("0.0.9", sha("9"));
    const moveP = runMove({ cfg: t.cfg, docker: t.docker, state: t.state, watch: fakeWatch }, { version: "0.0.9", serverDigest: sha("9") });
    await waitIdleEntered;
    expect(t.state.get().stage).toBe("verifying");
    gate.moveWatch?.();
    await moveP;
    moveEvents.push("move:done");
    expect(moveEvents).toEqual(["move:waitIdle:start", "move:waitIdle:done", "move:done"]);
  });
});

describe("a moved-away copy is held on purpose (BOS-4711)", () => {
  // Shaped like the server's real reason, which holds double quotes.
  const REASON = 'this copy was moved away and stays on standby on purpose. Run the "Clearing the mark" command on this machine';
  const ALERTS = {
    UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/bossman",
    UPDATER_WEBHOOK_URL: "https://hooks.example.com/bossman",
    UPDATER_HEARTBEAT_URL: "https://hc.example.com/ping",
  };
  type Env = ReturnType<typeof makeEnv>;
  const touched = (t: Env) => t.fake.calls.filter((c) => c.method !== "GET" || c.path.includes("/logs?"));
  const ticks = async (t: Env, n: number) => {
    let st = await t.watch.tick();
    for (let i = 1; i < n; i++) {
      t.advanceMin();
      st = await t.watch.tick();
    }
    t.advanceMin();
    return st;
  };

  test("no promote, restart, evidence, alert, webhook or heartbeat, and it is logged once", async () => {
    const t = makeEnv(ALERTS);
    const blue = t.fake.addLive("blue", "0.1.0");
    blue.role = "standby";
    blue.standbyReason = REASON;

    const st = await ticks(t, 10);
    expect(st).toMatchObject({ state: "healthy", consecutiveFails: 0, downSince: null, lastIncident: null, heldOnPurpose: HELD_ON_PURPOSE_WORDS });
    expect(t.fake.signals).toEqual([]);
    expect(touched(t)).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(existsSync(path.join(t.stateDir, "watch-evidence.log"))).toBe(false);
    expect(t.logs.filter((l) => l.includes(HELD_ON_PURPOSE_WORDS))).toHaveLength(1);

    // A week on, after the updater restarted: still quiet, and the state file remembers that it was logged.
    t.advanceMin(7 * 24 * 60);
    t.watch.loadState();
    expect((await t.watch.tick()).heldOnPurpose).toBe(HELD_ON_PURPOSE_WORDS);
    expect(t.logs.filter((l) => l.includes(HELD_ON_PURPOSE_WORDS))).toHaveLength(1);
    expect(t.sent).toEqual([]);
  });

  test("a proxy that stops later is left stopped while the server still says it is held", async () => {
    const t = makeEnv(ALERTS);
    const blue = t.fake.addLive("blue", "0.1.0");
    blue.role = "standby";
    blue.standbyReason = REASON;
    await ticks(t, 1);
    t.proxy.running = false;
    expect(await ticks(t, 6)).toMatchObject({ state: "healthy", heldOnPurpose: HELD_ON_PURPOSE_WORDS });
    expect(t.proxy.running).toBe(false);
    expect(t.sent).toEqual([]);

    // The server stops answering too: no longer known to be held, so it is an outage like any other.
    blue.running = false;
    const st = await ticks(t, 1);
    expect(st).toMatchObject({ state: "degraded", consecutiveFails: 1 });
    expect(st.heldOnPurpose).toBeUndefined();
  });

  test.each(["exited server", "stopped proxy and exited server"])("a recovery that turns up a held copy goes quiet (%s)", async (shape) => {
    const t = makeEnv(ALERTS);
    const blue = t.fake.addLive("blue", "0.1.0", { running: false });
    if (shape.startsWith("stopped proxy")) t.proxy.running = false;
    t.fake.onStart = (name) => {
      if (name !== "server-blue") return;
      blue.role = "standby";
      blue.standbyReason = REASON;
    };
    const st = await ticks(t, 6);
    expect(st).toMatchObject({ state: "healthy", lastIncident: null, heldOnPurpose: HELD_ON_PURPOSE_WORDS });
    expect(t.fake.signals).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(t.fake.calls.some((c) => c.path.includes("server-blue/stop"))).toBe(false);
  });

  test.each([
    ["null", null],
    ["missing", undefined],
    ["empty", ""],
  ])("standby with a %s reason is still a failure: it recovers and alerts", async (_name, reason) => {
    const t = makeEnv({ UPDATER_NTFY_ALERT_URL: ALERTS.UPDATER_NTFY_ALERT_URL });
    const blue = t.fake.addLive("blue", "0.1.0");
    blue.role = "standby";
    blue.standbyReason = reason;
    // The promote signal is refused, so the outage lasts.
    t.fake.failCall = (c) => (c.path.includes("/kill?") ? { status: 204, body: Buffer.alloc(0) } : undefined);

    const st = await ticks(t, 4);
    expect(st.state).toBe("down");
    expect(st.heldOnPurpose).toBeUndefined();
    expect(t.fake.calls.filter((c) => c.path.includes("server-blue/kill?signal=SIGUSR2"))).toHaveLength(2);
    expect(t.sent.map((r) => r.headers?.["Title"])).toEqual(["Boss Man is down (recovery failed)"]);
  });

  test("only ok, standby and a non-empty text reason count as held", () => {
    const held = (body: object, status = 200) => checkReadyResponse(status, JSON.stringify(body));
    expect(held({ ok: true, role: "standby", standbyReason: REASON })).toMatchObject({ ok: false, held: true });
    for (const standbyReason of [null, "", true, 1, {}]) expect(held({ ok: true, role: "standby", standbyReason })).not.toHaveProperty("held");
    expect(held({ ok: false, role: "standby", standbyReason: REASON })).not.toHaveProperty("held");
    expect(held({ ok: true, role: "standby", standbyReason: REASON }, 503)).not.toHaveProperty("held");
    expect(held({ ok: true, role: "leader", standbyReason: REASON })).toEqual({ ok: true });
  });

  test("the direct server probe carries the reason", async () => {
    // A loopback address of its own, because the probe's port is fixed.
    const host = "127.47.11.1";
    const srv = http.createServer((_req, res) => void res.end(JSON.stringify({ ok: true, role: "standby", standbyReason: REASON })));
    await new Promise<void>((resolve, reject) => srv.once("error", reject).listen(3100, host, resolve));
    try {
      expect(await httpProbe(host)).toMatchObject({ ok: true, role: "standby", standbyReason: REASON });
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test("a 'back up' notice still waiting to be re-sent is dropped, not sent later", async () => {
    const t = makeEnv({ UPDATER_NTFY_ALERT_URL: ALERTS.UPDATER_NTFY_ALERT_URL });
    const blue = t.fake.addLive("blue", "0.1.0");
    blue.healthy = false;
    await ticks(t, 4);
    t.setHttpStatus(500);
    blue.healthy = true;
    await ticks(t, 1);
    const attempts = t.sent.length;
    expect(t.sent.at(-1)?.headers?.["Title"]).toBe("Boss Man is back up");

    t.setHttpStatus(200);
    blue.role = "standby";
    blue.standbyReason = REASON;
    await ticks(t, 2);
    blue.role = "leader";
    blue.standbyReason = null;
    await ticks(t, 2);
    expect(t.sent).toHaveLength(attempts);
  });

  test("an open outage closes with no 'back up' message, and clearing the mark resumes normal watching", async () => {
    const t = makeEnv(ALERTS);
    const blue = t.fake.addLive("blue", "0.1.0");
    blue.healthy = false;
    expect((await ticks(t, 4)).lastIncident).toMatchObject({ outcome: "alerted", paged: true });
    const alerts = t.sent.length;
    expect(alerts).toBe(2); // ntfy and webhook, both "down"

    blue.healthy = true;
    blue.role = "standby";
    blue.standbyReason = REASON;
    expect(await ticks(t, 3)).toMatchObject({ state: "healthy", consecutiveFails: 0, downSince: null, lastIncident: null });
    expect(t.sent).toHaveLength(alerts);

    // Mark cleared, copy still on standby: counting starts again from one, then the usual promotion.
    blue.standbyReason = null;
    const first = await ticks(t, 1);
    expect(first).toMatchObject({ state: "degraded", consecutiveFails: 1, lastIncident: null });
    expect(first.heldOnPurpose).toBeUndefined();
    const st = await ticks(t, 2);
    expect(st).toMatchObject({ state: "healthy", lastIncident: { cause: "stuck_in_standby", outcome: "recovered", paged: false } });
    expect(t.fake.signals).toEqual(["server-blue SIGUSR2"]);
    expect(t.logs.filter((l) => l.includes("no longer held on purpose"))).toHaveLength(1);
    await ticks(t, 1);
    expect(t.sent.slice(alerts).map((r) => r.url)).toEqual([ALERTS.UPDATER_HEARTBEAT_URL]);
  });

  test("BOS-4609: PUT /watch/config validates, persists mode 0600 across restarts, overrides images.env, falls back when removed, and never exposes tokens", async () => {
    const envToken = ["tk", "env", "secret", "999"].join("_");
    const savedToken = ["tk", "saved", "secret", "123"].join("_");
    const t = makeEnv({
      UPDATER_WATCH_DOWN_TICKS: "1",
      UPDATER_WATCH_MAX_ATTEMPTS: "0",
      UPDATER_HEARTBEAT_URL: "https://hc-env.example.com/secret-path-env",
      UPDATER_NTFY_ALERT_URL: "https://ntfy-env.example.com",
      UPDATER_NTFY_ALERT_TOPIC: "env_topic",
      UPDATER_NTFY_ALERT_TOKEN: envToken,
      UPDATER_WEBHOOK_URL: "https://hooks-env.example.com/secret-hook-env",
    });
    const blue = t.fake.addLive("blue", "0.1.0", { running: true, live: true });
    const KEY = "updater-secret-key";
    const srv = createServer({ cfg: t.cfg, docker: t.docker, state: t.state, watch: t.watch }, KEY);
    await new Promise<void>((r) => srv.server.listen(0, "127.0.0.1", r));
    const port = (srv.server.address() as AddressInfo).port;
    const req = (method: string, reqPath: string, body?: string, auth: string | null = `Bearer ${KEY}`) =>
      new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const headers: Record<string, string> = {};
        if (auth) headers["authorization"] = auth;
        if (body !== undefined) headers["content-type"] = "application/json";
        const r = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }));
        });
        r.on("error", reject);
        if (body !== undefined) r.write(body);
        r.end();
      });

    try {
      // Initially images.env is in force; GET /status exposes only hostnames, never paths or tokens.
      const initStatus = await req("GET", "/status");
      expect(initStatus.status).toBe(200);
      const initJson = JSON.stringify(initStatus.json);
      expect(initJson).not.toContain(envToken);
      expect(initJson).not.toContain("secret-path-env");
      expect(initJson).not.toContain("secret-hook-env");
      expect(initStatus.json["watch"]).toMatchObject({
        heartbeatConfigured: true,
        alertChannel: "ntfy_url",
        sources: {
          heartbeat: { active: "env", envSet: true, envHost: "hc-env.example.com" },
          ntfyAlert: { active: "env", envSet: true, envHost: "ntfy-env.example.com", envTopic: "env_topic", envHasToken: true },
          webhook: { active: "env", envSet: true, envHost: "hooks-env.example.com" },
        },
      });

      // Auth, method, query string, body cap, and schema checks
      expect((await req("PUT", "/watch/config", JSON.stringify({ heartbeatUrl: null, ntfyAlert: null, webhookUrl: null }), null)).status).toBe(401);
      expect((await req("POST", "/watch/config", JSON.stringify({ heartbeatUrl: null, ntfyAlert: null, webhookUrl: null }))).status).toBe(405);
      expect((await req("PUT", "/watch/config?x=1", JSON.stringify({ heartbeatUrl: null, ntfyAlert: null, webhookUrl: null }))).status).toBe(400);
      expect((await req("PUT", "/watch/config", JSON.stringify({ heartbeatUrl: `https://example.com/${"a".repeat(4200)}`, ntfyAlert: null, webhookUrl: null }))).status).toBe(400);
      expect((await req("PUT", "/watch/config", JSON.stringify({ heartbeatUrl: "https://user:pass@hc.example.com/1", ntfyAlert: null, webhookUrl: null }))).status).toBe(400);
      expect((await req("PUT", "/watch/config", JSON.stringify({ heartbeatUrl: null, ntfyAlert: { url: "https://ntfy.example.com", topic: "bad topic!", token: null }, webhookUrl: null }))).status).toBe(400);
      expect((await req("PUT", "/watch/config", JSON.stringify({ heartbeatUrl: null }))).status).toBe(400);

      // Save in-app overrides for heartbeat, ntfy alert (with token) and webhook
      const savedRes = await req(
        "PUT",
        "/watch/config",
        JSON.stringify({
          heartbeatUrl: "https://hc-ui.example.com/ping-1",
          ntfyAlert: { url: "https://ntfy-ui.example.com/", topic: "ui_alerts", token: savedToken },
          webhookUrl: "https://hooks-ui.example.com/hook-1",
        }),
      );
      expect(savedRes.status).toBe(200);
      expect(JSON.stringify(savedRes.json)).not.toContain(savedToken);
      expect(savedRes.json["watch"]).toMatchObject({
        heartbeatConfigured: true,
        alertChannel: "ntfy_url",
        sources: {
          heartbeat: { active: "settings", envSet: true, envHost: "hc-env.example.com" },
          ntfyAlert: { active: "settings", envSet: true, envHost: "ntfy-env.example.com" },
          webhook: { active: "settings", envSet: true, envHost: "hooks-env.example.com" },
        },
      });

      // Persisted mode 0600; GET /status never exposes token
      const cfgFile = path.join(t.stateDir, "watch-config.json");
      expect(statSync(cfgFile).mode & 0o777).toBe(0o600);
      const afterStatus = await req("GET", "/status");
      expect(JSON.stringify(afterStatus.json)).not.toContain(savedToken);

      // Healthy tick pings Settings heartbeat URL (overriding images.env)
      await t.watch.tick();
      expect(t.sent.at(-1)).toMatchObject({ method: "GET", url: "https://hc-ui.example.com/ping-1" });

      // Simulate updater restart/self-update reading the same stateDir: still uses saved Settings config
      const sentAfterRestart: HttpSendRequest[] = [];
      blue.healthy = false;
      const watchAfterRestart = createWatchman({
        cfg: t.cfg,
        docker: t.docker,
        state: t.state,
        clock: t.fake.clock,
        probe: t.fake.probe,
        proxyProbe: async () => ({ ok: false, reason: "502" }),
        httpSend: async (r) => {
          sentAfterRestart.push(r);
          return 200;
        },
      });
      expect(watchAfterRestart.status()).toMatchObject({
        heartbeatConfigured: true,
        sources: {
          heartbeat: { active: "settings", envSet: true },
          ntfyAlert: { active: "settings", envSet: true },
          webhook: { active: "settings", envSet: true },
        },
      });
      await watchAfterRestart.tick();
      expect(sentAfterRestart).toHaveLength(2);
      expect(sentAfterRestart[0]).toMatchObject({
        method: "POST",
        url: "https://ntfy-ui.example.com/ui_alerts",
        headers: expect.objectContaining({ Authorization: `Bearer ${savedToken}` }),
      });
      expect(sentAfterRestart[1]).toMatchObject({
        method: "POST",
        url: "https://hooks-ui.example.com/hook-1",
      });

      // Removing all Settings overrides removes watch-config.json and falls back to images.env
      const cleared = await req("PUT", "/watch/config", JSON.stringify({ heartbeatUrl: null, ntfyAlert: null, webhookUrl: null }));
      expect(cleared.status).toBe(200);
      expect(existsSync(cfgFile)).toBe(false);
      expect(cleared.json["watch"]).toMatchObject({
        heartbeatConfigured: true,
        sources: {
          heartbeat: { active: "env", envSet: true },
          ntfyAlert: { active: "env", envSet: true },
          webhook: { active: "env", envSet: true },
        },
      });
    } finally {
      await new Promise<void>((r) => srv.server.close(() => r()));
    }
  });
});
