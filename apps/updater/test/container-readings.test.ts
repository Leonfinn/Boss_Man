// BOS-4655: per-container memory in use, memory limit and log limit on an image install, via a stand-in Docker API.
// Proves: each container of this install is recorded, failed stats leave memoryBytes out (never 0), containers of other
// projects on the same host are never touched or reported, no log contents are read, and readings are exposed on GET /status.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "vitest";
import { createContainerReadingsCache, inspectContainerReadings, memoryUsageBytes, parseLogLimitBytes } from "../src/container-readings.js";
import { createServer } from "../src/server.js";
import { dockerClient, FakeDaemon, HELPER_CFG, LABEL, stateStore, swapConfig, tmpDir } from "./fake-daemon.js";

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const AT = "2026-12-27T07:00:00.000Z";
const CAP = { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } };
const NO_LIMIT = { Type: "json-file", Config: {} };

const cfg = swapConfig(HELPER_CFG);
const clientOf = (fake: FakeDaemon) => dockerClient(fake.transport, { installLabel: cfg.installLabel, volume: cfg.packVolume, network: cfg.network });

describe("BOS-4655: parseLogLimitBytes and memoryUsageBytes helpers", () => {
  test("parses Docker max-size values into bytes and ignores empty, zero or invalid values", () => {
    expect(parseLogLimitBytes("10m")).toBe(10 * MB);
    expect(parseLogLimitBytes("512k")).toBe(512 * 1024);
    expect(parseLogLimitBytes("1g")).toBe(GB);
    expect(parseLogLimitBytes("10485760")).toBe(10 * MB);
    expect(parseLogLimitBytes("50MiB")).toBe(50 * MB);
    expect(parseLogLimitBytes("10MB")).toBe(10_000_000);
    expect(parseLogLimitBytes("0")).toBeUndefined();
    expect(parseLogLimitBytes("-1")).toBeUndefined();
    expect(parseLogLimitBytes("")).toBeUndefined();
    expect(parseLogLimitBytes("bogus")).toBeUndefined();
  });

  test("subtracts file cache like docker stats and leaves unread or empty stats undefined (never 0)", () => {
    expect(memoryUsageBytes({ memory_stats: { usage: 500 * MB, stats: { inactive_file: 100 * MB } } })).toBe(400 * MB);
    expect(memoryUsageBytes({ memory_stats: { usage: 500 * MB, stats: { total_inactive_file: 120 * MB, inactive_file: 100 * MB } } })).toBe(380 * MB);
    expect(memoryUsageBytes({ memory_stats: { usage: 500 * MB, stats: { cache: 50 * MB } } })).toBe(450 * MB);
    expect(memoryUsageBytes({ memory_stats: { usage: 200 * MB } })).toBe(200 * MB);
    expect(memoryUsageBytes({})).toBeUndefined();
    expect(memoryUsageBytes({ memory_stats: {} })).toBeUndefined();
    expect(memoryUsageBytes(null)).toBeUndefined();
  });
});

describe("BOS-4655: inspectContainerReadings against a stand-in Docker API", () => {
  test("records memory in use, memory limit and log limit for this install, omits failed reads (never 0), and skips other projects", async () => {
    const fake = new FakeDaemon();

    const blue = fake.addLive("blue", "0.1.0-beta.8", { running: true, live: true });
    blue.memoryLimit = 2 * GB;
    blue.logConfig = CAP;
    blue.memoryStats = { memory_stats: { usage: 950 * MB, stats: { inactive_file: 50 * MB }, limit: 2 * GB } };

    // Stopped standby colour: holds no memory (0), no /stats call made for it.
    const green = fake.addLive("green", "0.1.0-beta.7", { running: false, live: false });
    green.memoryLimit = 2 * GB;
    green.logConfig = CAP;

    // Database with no memory limit (Memory=0) and no log limit (json-file with empty Config).
    const db = fake.addPlain("test-db", { [LABEL]: "test", "com.docker.compose.project": "test", "com.docker.compose.service": "db" });
    db.memoryLimit = 0;
    db.logConfig = NO_LIMIT;
    db.memoryStats = { memory_stats: { usage: 420 * MB, stats: { total_inactive_file: 120 * MB } } };

    // Runner created by the launcher with a custom log limit and memory limit.
    const runner = fake.addPlain("boss-man-runner-acme", { [LABEL]: "test", "boss-man.launcher": "1", "boss-man.company": "acme" });
    runner.memoryLimit = 6 * GB;
    runner.logConfig = { Type: "json-file", Config: { "max-size": "50m", "max-file": "3" } };
    runner.memoryStats = { memory_stats: { usage: 3 * GB + 200 * MB, stats: { inactive_file: 200 * MB } } };

    // Proxy using the `local` log driver (self-limiting without max-size).
    const proxy = fake.addPlain("test-proxy", { [LABEL]: "test", "com.docker.compose.project": "test", "com.docker.compose.service": "proxy" });
    proxy.memoryLimit = 256 * MB;
    proxy.logConfig = { Type: "local", Config: {} };
    proxy.memoryStats = { memory_stats: { usage: 64 * MB } };

    // Launcher whose /stats call fails: memoryBytes must be omitted (never 0), while its limits are still reported.
    const launcher = fake.addLauncher("0.1.0-beta.8");
    launcher.memoryLimit = 512 * MB;
    launcher.logConfig = CAP;

    // Netguard whose /stats returns an empty body (unreadable): memoryBytes must be omitted (never 0).
    const guard = fake.addPlain("boss-man-netguard-acme", { [LABEL]: "test", "boss-man.netguard": "1", "boss-man.company": "acme" });
    guard.memoryLimit = 64 * MB;
    guard.logConfig = CAP;
    guard.memoryStats = {};

    // Containers belonging to OTHER projects on the same Docker host: must never be inspected, stats-read or reported.
    const otherDb = fake.addPlain("penpot-postgres", { "com.docker.compose.project": "penpot", "com.docker.compose.service": "postgres" });
    otherDb.memoryLimit = GB;
    otherDb.memoryStats = { memory_stats: { usage: 500 * MB } };
    const otherInstall = fake.addPlain("staging-server-blue", { [LABEL]: "staging", "com.bossman.colour": "blue" });
    otherInstall.memoryLimit = 2 * GB;
    otherInstall.memoryStats = { memory_stats: { usage: 700 * MB } };

    fake.failCall = (c) => (c.path === `/containers/${launcher.id}/stats?stream=false&one-shot=true` ? { status: 500, body: Buffer.from('{"message":"stats unavailable"}') } : undefined);

    const docker = clientOf(fake);
    const readings = await inspectContainerReadings(docker, { installLabel: cfg.installLabel, dbContainer: "test-db", nowIso: () => AT });

    expect(readings.install).toBe("test");
    expect(readings.checkedAt).toBe(AT);
    expect(Object.keys(readings.containers).sort()).toEqual([
      "boss-man-netguard-acme",
      "boss-man-runner-acme",
      "launcher",
      "server-blue",
      "server-green",
      "test-db",
      "test-proxy",
    ]);

    expect(readings.containers["server-blue"]).toEqual({
      memoryBytes: 900 * MB,
      memoryLimitBytes: 2 * GB,
      logDriver: "json-file",
      logLimitBytes: 10 * MB,
      logLimited: true,
      service: "server-blue",
      install: "test",
    });
    expect(readings.containers["server-green"]).toEqual({
      memoryBytes: 0,
      memoryLimitBytes: 2 * GB,
      logDriver: "json-file",
      logLimitBytes: 10 * MB,
      logLimited: true,
      service: "server-green",
      install: "test",
    });
    expect(readings.containers["test-db"]).toEqual({
      memoryBytes: 300 * MB,
      logDriver: "json-file",
      logLimited: false,
      project: "test",
      service: "db",
      install: "test",
    });
    expect(readings.containers["test-db"]!.memoryLimitBytes).toBeUndefined();
    expect(readings.containers["test-db"]!.logLimitBytes).toBeUndefined();

    expect(readings.containers["boss-man-runner-acme"]).toEqual({
      memoryBytes: 3 * GB,
      memoryLimitBytes: 6 * GB,
      logDriver: "json-file",
      logLimitBytes: 50 * MB,
      logLimited: true,
      install: "test",
      launcher: true,
    });
    expect(readings.containers["test-proxy"]).toEqual({
      memoryBytes: 64 * MB,
      memoryLimitBytes: 256 * MB,
      logDriver: "local",
      logLimited: true,
      project: "test",
      service: "proxy",
      install: "test",
    });

    // Failed and empty stats leave memoryBytes out (never 0).
    expect(readings.containers["launcher"]).toEqual({
      memoryLimitBytes: 512 * MB,
      logDriver: "json-file",
      logLimitBytes: 10 * MB,
      logLimited: true,
      install: "test",
    });
    expect("memoryBytes" in readings.containers["launcher"]!).toBe(false);
    expect("memoryBytes" in readings.containers["boss-man-netguard-acme"]!).toBe(false);

    // No logBytes is ever reported.
    for (const r of Object.values(readings.containers)) {
      expect("logBytes" in r).toBe(false);
    }

    // Other projects' containers were never reported or touched by any Docker call.
    expect(readings.containers["penpot-postgres"]).toBeUndefined();
    expect(readings.containers["staging-server-blue"]).toBeUndefined();
    for (const c of fake.calls) {
      expect(c.method).toBe("GET");
      expect(c.path).not.toContain("/logs");
      expect(c.path).not.toContain("/exec");
      expect(c.path).not.toContain(otherDb.id);
      expect(c.path).not.toContain(otherInstall.id);
      expect(c.path).not.toContain(`/containers/${green.id}/stats`);
    }
  });

  test("cache keeps the last good reading when Docker listing fails, and GET /status exposes it", async () => {
    const fake = new FakeDaemon();
    const blue = fake.addLive("blue", "0.1.0-beta.8", { running: true, live: true });
    blue.memoryLimit = 2 * GB;
    blue.logConfig = CAP;
    blue.memoryStats = { memory_stats: { usage: 512 * MB } };

    const docker = clientOf(fake);
    const logs: string[] = [];
    const cache = createContainerReadingsCache(
      () => inspectContainerReadings(docker, { installLabel: cfg.installLabel, nowIso: () => AT }),
      (m) => void logs.push(m),
    );

    const refused = { status: 500, body: Buffer.from('{"message":"daemon busy"}') };
    fake.failCall = () => refused;
    await cache.refresh();
    expect(cache.get()).toBeNull();

    fake.failCall = undefined;
    await cache.refresh();
    const first = cache.get();
    expect(first?.containers["server-blue"]?.memoryBytes).toBe(512 * MB);

    fake.failCall = () => refused;
    await cache.refresh();
    expect(cache.get()).toBe(first);
    expect(logs).toHaveLength(2);

    const state = stateStore(tmpDir("container-readings"));
    const srv = createServer({ cfg, docker, state, containerReadings: () => cache.get() }, "test-key");
    await new Promise<void>((r) => srv.server.listen(0, "127.0.0.1", r));
    try {
      const port = (srv.server.address() as AddressInfo).port;
      const body = await new Promise<Record<string, unknown>>((resolve, reject) => {
        http.get({ host: "127.0.0.1", port, path: "/status", headers: { authorization: "Bearer test-key" } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>));
        }).on("error", reject);
      });
      expect(body["containers"]).toEqual(first);
    } finally {
      await new Promise<void>((r) => srv.server.close(() => r()));
    }
  });
});
