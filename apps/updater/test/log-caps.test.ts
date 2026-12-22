// BOS-4100: every container the updater creates carries the 30 MB log cap (3 files of 10 MB), including the launcher and the next
// updater it re-creates at an update: compose gave the first ones a cap, and a re-created one would otherwise lose it.
// Reads the create request body, which is what Docker receives.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "vitest";
import { hasLogCapAtMost, inspectComposeLogCaps, LOG_CAP_CEILING_MB, parseDockerSizeBytes } from "../src/log-caps.js";
import { packInstallerSpec } from "../src/pack.js";
import { createServer } from "../src/server.js";
import { colourSpec, guardCheckSpec, launcherSpec, LOG_CONFIG, migrateSpec, updaterSpec, type SwapReady } from "../src/spec.js";
import { dockerClient, FakeDaemon, HELPER_CFG, LABEL, stateStore, swapConfig, tmpDir } from "./fake-daemon.js";
import { sha } from "./helpers.js";

const cfg = swapConfig(HELPER_CFG) as SwapReady;
const CAP = { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } };
const IMG = `ghcr.io/example/boss-man-server@${sha("1")}`;

describe("updater containers cap their log", () => {
  test("the cap is 3 files of 10 MB", () => {
    expect(LOG_CONFIG).toEqual(CAP);
  });

  test("the launcher the updater re-creates", () => {
    const body = launcherSpec(cfg, { version: "0.2.0", launcher: sha("2"), runner: sha("3"), netguard: sha("4") });
    expect(body.HostConfig.LogConfig).toEqual(CAP);
  });

  test("the next updater the updater re-creates", () => {
    expect(updaterSpec(cfg, IMG, "0.2.0", sha("5")).HostConfig.LogConfig).toEqual(CAP);
  });

  test("a server colour, the migrate one-shot, the guard check and the pack installer", () => {
    expect(colourSpec(cfg, { colour: "blue", image: IMG, version: "0.2.0", digest: sha("1"), role: "standby" }).HostConfig.LogConfig).toEqual(CAP);
    expect(migrateSpec(cfg, IMG, "0.2.0").HostConfig.LogConfig).toEqual(CAP);
    expect(guardCheckSpec(cfg, IMG, "0.2.0").HostConfig.LogConfig).toEqual(CAP);
    expect(packInstallerSpec(cfg, IMG).HostConfig.LogConfig).toEqual(CAP);
  });
});

describe("BOS-4126: read-only compose log-cap inspection (Design 2)", () => {
  test("parses Docker max-size strings and checks the 30 MB per-container ceiling", () => {
    expect(parseDockerSizeBytes("10m")).toBe(10 * 1024 * 1024);
    expect(parseDockerSizeBytes("512k")).toBe(512 * 1024);
    expect(parseDockerSizeBytes("10485760")).toBe(10485760);
    expect(parseDockerSizeBytes("bogus")).toBeNull();

    expect(hasLogCapAtMost({ Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } })).toBe(true);
    expect(hasLogCapAtMost({ Type: "local", Config: { "max-size": "15m", "max-file": "2" } })).toBe(true);
    expect(hasLogCapAtMost({ Type: "json-file", Config: { "max-size": "30m" } })).toBe(true);
    expect(hasLogCapAtMost({ Type: "none", Config: {} })).toBe(true);

    // Missing cap or over 30 MB fails
    expect(hasLogCapAtMost(undefined)).toBe(false);
    expect(hasLogCapAtMost({ Type: "json-file", Config: {} })).toBe(false);
    expect(hasLogCapAtMost({ Type: "json-file", Config: { "max-size": "20m", "max-file": "2" } })).toBe(false);
    expect(hasLogCapAtMost({ Type: "json-file", Config: { "max-size": "10m", "max-file": "0" } })).toBe(false);
    expect(hasLogCapAtMost({ Type: "syslog", Config: {} })).toBe(false);
  });

  test("detects an older install missing the 30 MB log limit on db, backup, proxy or setup, clears once capped, and never touches db volumes or backups", async () => {
    const fake = new FakeDaemon();
    const db = fake.addPlain("test-db", { [LABEL]: "test", "com.docker.compose.service": "db" });
    db.logConfig = { Type: "json-file", Config: {} };
    const backup = fake.addPlain("test-backup", { [LABEL]: "test", "com.docker.compose.service": "backup" });
    backup.logConfig = { Type: "json-file", Config: {} };
    const proxy = fake.addPlain("test-proxy", { [LABEL]: "test", "com.docker.compose.service": "proxy" });
    proxy.logConfig = { Type: "json-file", Config: { "max-size": "50m", "max-file": "2" } };
    const setup = fake.addPlain("test-setup", { [LABEL]: "test", "com.docker.compose.service": "setup" });
    setup.logConfig = { Type: "json-file", Config: {} };
    // Another install's uncapped container must be ignored completely
    const otherDb = fake.addPlain("other-db", { [LABEL]: "other-install", "com.docker.compose.service": "db" });
    otherDb.logConfig = { Type: "json-file", Config: {} };

    const docker = dockerClient(fake.transport, {
      installLabel: cfg.installLabel,
      volume: cfg.packVolume,
      network: cfg.network,
    });

    const before = await inspectComposeLogCaps(docker, "test-db", "2026-12-22T19:00:00.000Z");
    expect(before).toEqual({
      uncapped: ["db", "backup", "proxy", "setup"],
      ceilingMb: LOG_CAP_CEILING_MB,
      checkedAt: "2026-12-22T19:00:00.000Z",
    });

    // Audit EVERY Docker API call recorded: read-only inspect/list ONLY — zero writes, execs, restarts, deletes, volume or backup touches.
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const c of fake.calls) {
      expect(c.method, `unexpected write call: ${c.method} ${c.path}`).toBe("GET");
      expect(
        c.path.startsWith("/containers/json?") || /^\/containers\/[^/]+\/json$/.test(c.path),
        `unexpected Docker path: ${c.path}`,
      ).toBe(true);
      expect(c.path).not.toContain("exec");
      expect(c.path).not.toContain("volume");
      expect(c.path).not.toContain("backup");
    }

    // Exposed on GET /status
    const state = stateStore(tmpDir("log-caps"));
    const srv = createServer({ cfg, docker, state, logCaps: () => before }, "test-key");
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
      expect(body["composeLogCaps"]).toEqual(before);
    } finally {
      await new Promise<void>((r) => srv.server.close(() => r()));
    }

    // Once the owner applies the 30 MB cap on db, backup, proxy (and setup is removed or capped), uncapped clears automatically.
    db.logConfig = CAP;
    backup.logConfig = CAP;
    proxy.logConfig = CAP;
    fake.containers.delete("test-setup");
    fake.calls.length = 0;

    const after = await inspectComposeLogCaps(docker, "test-db", "2026-12-22T19:05:00.000Z");
    expect(after).toEqual({
      uncapped: [],
      ceilingMb: 30,
      checkedAt: "2026-12-22T19:05:00.000Z",
    });
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
  });
});
