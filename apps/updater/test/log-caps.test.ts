// BOS-4100: every container the updater creates carries the 30 MB log cap (3 files of 10 MB), including the launcher and the next
// updater it re-creates at an update: compose gave the first ones a cap, and a re-created one would otherwise lose it.
// Reads the create request body, which is what Docker receives.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "vitest";
import { createLogCapsCache, hasLogLimit, inspectComposeLogCaps, LOG_CAP_CEILING_MB } from "../src/log-caps.js";
import { packInstallerSpec } from "../src/pack.js";
import { createServer } from "../src/server.js";
import { colourSpec, guardCheckSpec, launcherSpec, LOG_CONFIG, migrateSpec, updaterSpec, type SwapReady } from "../src/spec.js";
import { dockerClient, FakeDaemon, HELPER_CFG, LABEL, stateStore, swapConfig, tmpDir, type Fc } from "./fake-daemon.js";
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

/** What Docker reports for a container made with no `logging:` block. */
const NO_LIMIT = { Type: "json-file", Config: {} };
const AT = "2020-01-01T00:00:00.000Z";
const SERVICE = "com.docker.compose.service";

const clientOf = (fake: FakeDaemon) => dockerClient(fake.transport, { installLabel: cfg.installLabel, volume: cfg.packVolume, network: cfg.network });

/**
 * The containers the released docker-compose.images.yml files up to v0.1.0-beta.6 make: no `logging:` block anywhere, and the install
 * label on db and proxy only. backup and setup carry just what compose itself adds.
 */
function olderInstall() {
  const fake = new FakeDaemon();
  const add = (name: string, labels: Record<string, string>) => Object.assign(fake.addPlain(name, labels), { logConfig: NO_LIMIT as Fc["logConfig"] });
  const db = add("test-db", { [LABEL]: "test", [SERVICE]: "db" });
  const proxy = add("test-proxy", { [LABEL]: "test", [SERVICE]: "proxy" });
  const backup = add("test-backup", { [SERVICE]: "backup" });
  const setup = add("test-setup", { [SERVICE]: "setup" });
  setup.running = false;
  // Another install's container on the same host is never looked at.
  add("other-db", { [LABEL]: "other-install", [SERVICE]: "db" });
  return { fake, docker: clientOf(fake), db, proxy, backup, setup };
}

describe("BOS-4126: containers with no log limit", () => {
  test("only a container whose log can grow for ever counts: a limit the owner raised is a limit", () => {
    type Given = Parameters<typeof hasLogLimit>[0];
    const limited: Given[] = [
      CAP,
      { Type: "json-file", Config: { "max-size": "50m", "max-file": "5" } }, // BOSSMAN_LOG_MAX_SIZE=50m, BOSSMAN_LOG_MAX_FILE=5
      { Type: "json-file", Config: { "max-size": "1g" } },
      { Type: "json-file", Config: { "max-size": "10485760", "max-file": "3" } },
      { Type: "local", Config: {} }, // 5 files of 20 MB unless told otherwise
      { Type: "none", Config: {} },
      { Type: "journald", Config: {} },
    ];
    const unlimited: Given[] = [undefined, null, {}, NO_LIMIT, { Type: "json-file", Config: null }, { Type: "json-file", Config: { "max-file": "3" } }, { Type: "json-file", Config: { "max-size": "-1" } }, { Type: "json-file", Config: { "max-size": "0" } }];
    for (const c of limited) expect(hasLogLimit(c), JSON.stringify(c)).toBe(true);
    for (const c of unlimited) expect(hasLogLimit(c), JSON.stringify(c)).toBe(false);
  });

  test("an install whose owner raised the log limit in images.env gets no notice", async () => {
    const t = olderInstall();
    for (const c of [t.db, t.proxy, t.backup, t.setup]) {
      c.labels[LABEL] = "test";
      c.logConfig = { Type: "json-file", Config: { "max-size": "50m", "max-file": "5" } };
    }
    expect((await inspectComposeLogCaps(t.docker, "test-db")).uncapped).toEqual([]);
  });

  test.each(["db", "backup", "proxy"] as const)("%s alone without a limit is reported", async (svc) => {
    const t = olderInstall();
    for (const name of ["db", "proxy", "backup", "setup"] as const) {
      t[name].labels[LABEL] = "test";
      t[name].logConfig = name === svc ? NO_LIMIT : CAP;
    }
    expect((await inspectComposeLogCaps(t.docker, "test-db")).uncapped).toEqual([svc]);
    // A one-shot setup container without a limit is named with the others, but never keeps the notice up by itself.
    t.setup.logConfig = NO_LIMIT;
    expect((await inspectComposeLogCaps(t.docker, "test-db")).uncapped).toEqual([svc, "setup"]);
    t[svc].logConfig = CAP;
    expect((await inspectComposeLogCaps(t.docker, "test-db")).uncapped).toEqual([]);
  });

  test("a reading that fails keeps the last list, whichever call fails: it never reads as all clear", async () => {
    const t = olderInstall();
    const logs: string[] = [];
    const cache = createLogCapsCache(() => inspectComposeLogCaps(t.docker, "test-db", AT), (m) => void logs.push(m));
    const refused = { status: 500, body: Buffer.from('{"message":"daemon is busy"}') };

    // Nothing read yet: nothing is claimed.
    t.fake.failCall = () => refused;
    await cache.refresh();
    expect(cache.get()).toBeNull();

    t.fake.failCall = undefined;
    await cache.refresh();
    const first = cache.get();
    expect(first?.uncapped).toEqual(["db", "backup", "proxy"]);

    for (const part of ["/containers/json", `/containers/${t.db.id}/json`, `/containers/${t.proxy.id}/json`]) {
      t.fake.failCall = (c) => (c.path.startsWith(part) ? refused : undefined);
      await cache.refresh();
      expect(cache.get()).toBe(first);
    }
    expect(logs).toHaveLength(4);
  });

  test("an older install is told about every container without a limit, the notice clears once they have one, and only reads are sent", async () => {
    const { fake, docker, db, proxy, backup } = olderInstall();

    const before = await inspectComposeLogCaps(docker, "test-db", AT);
    expect(before).toEqual({ uncapped: ["db", "backup", "proxy"], ceilingMb: LOG_CAP_CEILING_MB, checkedAt: AT });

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

    // The owner's command re-creates the three from the current file: a limit, and the install label on backup too.
    for (const c of [db, proxy, backup]) c.logConfig = CAP;
    backup.labels[LABEL] = "test";
    fake.calls.length = 0;

    expect(await inspectComposeLogCaps(docker, "test-db", AT)).toEqual({ uncapped: [], ceilingMb: 30, checkedAt: AT });
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
  });
});
