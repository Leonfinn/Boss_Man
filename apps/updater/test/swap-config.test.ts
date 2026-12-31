// The swap settings (941b): absent = a move stops at ready-to-swap as in 941a; present = parsed strictly.
import { describe, expect, test } from "vitest";
import { LAYOUT } from "../src/spec.js";
import { swapConfig } from "./fake-daemon.js";
import { testConfig } from "./helpers.js";

describe("swap settings", () => {
  test("without the front network there is no swap", () => {
    expect(testConfig().swap).toBeNull();
  });

  test("with them: the install's values, the design's timings", () => {
    const sw = swapConfig().swap!;
    expect(sw).toMatchObject({ frontNetwork: "test_front", dbContainer: "test-db", readySeconds: 120, handoverSeconds: 30, soakSeconds: 900, soakCheckSeconds: 60, soakPollSeconds: 10, handoverCallSeconds: 1, backupsKeep: 3, layout: 2, selfName: "updater" });
    expect(sw.layout).toBe(LAYOUT);
    expect(sw.serverEnv).toContain("BOSSMAN_LAUNCHER=1");
    expect(sw.serverMounts[0]).toEqual({ source: "test_config", target: "/run/config", readOnly: true });
  });

  test("the updater's own settings are kept to give the next updater", () => {
    expect(swapConfig().rawEnv["UPDATER_FRONT_NETWORK"]).toBe("test_front");
    expect(Object.keys(swapConfig().rawEnv).every((k) => k.startsWith("UPDATER_"))).toBe(true);
  });

  test.each([
    ["a colour set in the spec env", { UPDATER_SPEC_ENV: "BOSSMAN_COLOUR=blue" }, /must not set BOSSMAN_COLOUR/],
    ["a role set in the spec env", { UPDATER_SPEC_ENV: "BOSSMAN_ROLE=auto" }, /must not set BOSSMAN_COLOUR or BOSSMAN_ROLE/],
    ["a release version set in the spec env", { UPDATER_SPEC_ENV: "BOSSMAN_VERSION=9.9.9" }, /must not set BOSSMAN_IMAGE_INSTALL, BOSSMAN_RELEASE_REPO or BOSSMAN_VERSION/],
    ["a line that is not KEY=value", { UPDATER_SPEC_ENV: "not a pair" }, /not KEY=value/],
    ["a mount that is not volume:/path", { UPDATER_SPEC_MOUNTS: "/etc:/etc" }, /not volume:\/path/],
    ["a mount with an odd mode", { UPDATER_SPEC_MOUNTS: "vol:/x:rw" }, /not volume:\/path/],
    ["no database container", { UPDATER_DB_CONTAINER: "" }, /UPDATER_DB_CONTAINER is not set/],
  ])("stops at start-up with %s", (_n, over, re) => {
    expect(() => swapConfig(over)).toThrowError(re);
  });

  test("BOS-4180: invalid optional watch settings degrade individually with secret-free warnings instead of crashing startup", () => {
    const secretToken = ["tk", "secret", "bad", "value"].join("_");
    const bad = swapConfig({
      UPDATER_WATCH_ENABLED: "sometimes",
      UPDATER_WATCH_DOWN_TICKS: "0",
      UPDATER_WATCH_RECOVERY_WAIT_SECONDS: "999",
      UPDATER_WATCH_MAX_ATTEMPTS: "11",
      UPDATER_WATCH_MAX_DAILY: "51",
      UPDATER_WATCH_NOTIFY_ON_RECOVERY: "maybe",
      UPDATER_WATCH_INTERVAL_SECONDS: "2",
      UPDATER_PROXY_HOST: "bad host!",
      UPDATER_PROXY_PORT: "99999",
      UPDATER_HEARTBEAT_URL: "ftp://secret-hb.example.com/ping?k=canary123",
      UPDATER_WEBHOOK_URL: "not-a-url-canary456",
      UPDATER_EGRESS_NETWORK: "bad network",
      // Valid URL, invalid token -> entire explicit NTFY_ALERT_* target disabled so no unauthenticated push fires
      UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com/alerts",
      UPDATER_NTFY_ALERT_TOPIC: "bad topic!",
      UPDATER_NTFY_ALERT_TOKEN: `${secretToken}\ninjected`,
    });
    // BOS-4805: the bad name is not used; the name worked out from the project's other networks is.
    expect(bad.swap!.egressNetwork).toBe("test_egress");
    expect(bad.watch).toMatchObject({
      enabled: true,
      downTicks: 3,
      recoveryWaitSeconds: 45,
      maxAttempts: 2,
      maxDaily: 3,
      notifyOnRecovery: false,
      intervalSeconds: 60,
      proxyHost: "proxy",
      proxyPort: 3100,
      ntfyAlertUrl: null,
      ntfyAlertTopic: null,
      ntfyAlertToken: null,
      webhookUrl: null,
      heartbeatUrl: null,
    });
    expect(bad.watch.warnings.length).toBeGreaterThanOrEqual(13);
    const joined = bad.watch.warnings.join("\n");
    // Warnings name the settings, never echo raw values or secrets
    expect(joined).toContain("WATCH_ENABLED");
    expect(joined).toContain("WATCH_DOWN_TICKS");
    expect(joined).toContain("HEARTBEAT_URL");
    expect(joined).toContain("this value is ignored.");
    expect(joined).toContain("WEBHOOK_URL");
    expect(joined).toContain("NTFY_ALERT_TOPIC");
    expect(joined).toContain("NTFY_ALERT_TOKEN");
    expect(joined).toContain("all the NTFY_ALERT settings are ignored.");
    expect(joined).toContain("UPDATER_EGRESS_NETWORK");
    expect(joined).not.toContain("canary123");
    expect(joined).not.toContain("canary456");
    expect(joined).not.toContain(secretToken);

    // One bad optional setting leaves other valid watch settings working
    const partial = swapConfig({
      UPDATER_HEARTBEAT_URL: "ftp://wrong.example.com",
      UPDATER_WATCH_DOWN_TICKS: "5",
      UPDATER_WEBHOOK_URL: "https://hooks.example.com/ok",
    });
    expect(partial.watch.heartbeatUrl).toBeNull();
    expect(partial.watch.downTicks).toBe(5);
    expect(partial.watch.webhookUrl).toBe("https://hooks.example.com/ok");
    expect(partial.watch.warnings).toHaveLength(1);
    expect(partial.watch.warnings[0]).toContain("HEARTBEAT_URL");
  });

  test("BOS-4180: WATCH_ENABLED=false turns the watch off, like 0, with no warning", () => {
    for (const off of ["0", "false", "False", "no", "OFF"]) {
      expect(swapConfig({ UPDATER_WATCH_ENABLED: off }).watch, off).toMatchObject({ enabled: false, warnings: [] });
    }
    for (const on of ["1", "true", "YES", "on"]) {
      expect(swapConfig({ UPDATER_WATCH_ENABLED: on }).watch, on).toMatchObject({ enabled: true, warnings: [] });
    }
  });

  test("BOS-4103: the server's memory limit takes a size or bytes, and a mistyped one keeps the default", () => {
    const read = (v: string) => swapConfig({ UPDATER_SERVER_MEMORY: v });
    for (const [v, bytes] of [["3221225472", 3 * 1024 ** 3], ["3g", 3 * 1024 ** 3], ["1.5GB", 1.5 * 1024 ** 3], ["512m", 512 * 1024 ** 2], ["0", 0], ["", 0]] as const) {
      expect(read(v).swap!.serverMemory, v).toBe(bytes);
      expect(read(v).watch.warnings, v).toEqual([]);
    }
    const bad = read("three gigs");
    expect(bad.swap!.serverMemory).toBe(3 * 1024 ** 3);
    expect(bad.watch.warnings).toEqual([expect.stringContaining("BOSSMAN_SERVER_MEMORY_BYTES")]);
  });

  test("watch settings default to BOS-4025 limits and accept valid overrides", () => {
    const def = swapConfig();
    expect(def.watch).toEqual({
      enabled: true,
      downTicks: 3,
      recoveryWaitSeconds: 45,
      maxAttempts: 2,
      maxDaily: 3,
      notifyOnRecovery: false,
      intervalSeconds: 60,
      proxyHost: "proxy",
      proxyPort: 3100,
      ntfyAlertUrl: null,
      ntfyAlertTopic: null,
      ntfyAlertToken: null,
      webhookUrl: null,
      heartbeatUrl: null,
      warnings: [],
    });
    expect(def.swap!.egressNetwork).toBe("test_egress");
    const custom = swapConfig({
      UPDATER_EGRESS_NETWORK: "boss-man_egress",
      UPDATER_WATCH_ENABLED: "0",
      UPDATER_WATCH_DOWN_TICKS: "5",
      UPDATER_WATCH_RECOVERY_WAIT_SECONDS: "60",
      UPDATER_WATCH_MAX_ATTEMPTS: "0",
      UPDATER_WATCH_MAX_DAILY: "0",
      UPDATER_WATCH_NOTIFY_ON_RECOVERY: "1",
      UPDATER_HEARTBEAT_URL: "https://hc-ping.example.com/abc",
      UPDATER_NTFY_ALERT_URL: "https://ntfy.example.com",
      UPDATER_NTFY_ALERT_TOPIC: "bossman_alerts",
      UPDATER_WEBHOOK_URL: "https://hooks.example.com/alert",
    });
    expect(custom.swap!.egressNetwork).toBe("boss-man_egress");
    expect(custom.watch).toMatchObject({
      enabled: false,
      downTicks: 5,
      recoveryWaitSeconds: 60,
      maxAttempts: 0,
      maxDaily: 0,
      notifyOnRecovery: true,
      heartbeatUrl: "https://hc-ping.example.com/abc",
      ntfyAlertUrl: "https://ntfy.example.com",
      ntfyAlertTopic: "bossman_alerts",
      webhookUrl: "https://hooks.example.com/alert",
    });
  });
});
