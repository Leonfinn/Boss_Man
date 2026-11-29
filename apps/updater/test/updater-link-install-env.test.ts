// Row 67 of the untested-helpers list: pure helpers in the updater's spec.ts and helpers.ts.
// `updaterLink` (the server's read-only mount of the updater's key folder, BOS-2713),
// `launcherInstallEnv` (BOS-2804: the pack volume and install label a launcher's helpers carry),
// and `helperRelease` (the release's launcher/runner/netguard digests). No Docker, disk or network.
import { describe, expect, test } from "vitest";
import { helperRelease } from "../src/helpers.js";
import type { Release } from "../src/schema.js";
import { launcherInstallEnv, updaterLink, type SwapReady } from "../src/spec.js";

const digest = (c: string) => `sha256:${c.repeat(64)}`;

type Mount = { source: string; target: string; readOnly: boolean };

const cfgOf = (over: { keyFile?: string; port?: number; installLabel?: string; packVolume?: string; selfName?: string; selfMounts?: Mount[] } = {}): SwapReady =>
  ({
    keyFile: over.keyFile ?? "/run/updater/key",
    port: over.port ?? 3106,
    installLabel: over.installLabel ?? "com.example.install=demo",
    packVolume: over.packVolume ?? "demo-claude-pack",
    swap: {
      selfName: over.selfName ?? "updater",
      selfMounts: over.selfMounts ?? [],
    },
  }) as unknown as SwapReady;

describe("updaterLink", () => {
  test("returns null when the install mounts nothing for the key file's folder", () => {
    expect(updaterLink(cfgOf({ selfMounts: [] }))).toBeNull();
  });

  test("returns null when a mount exists for a different target", () => {
    const cfg = cfgOf({ selfMounts: [{ source: "demo-state", target: "/run/updater/state", readOnly: true }] });
    expect(updaterLink(cfg)).toBeNull();
  });

  test("links the folder that holds the key file, as a read-only volume", () => {
    const cfg = cfgOf({
      keyFile: "/run/updater/keys/updater.key",
      selfMounts: [{ source: "demo-updater-keys", target: "/run/updater/keys", readOnly: false }],
    });
    const link = updaterLink(cfg)!;
    expect(link.mount).toEqual({ Type: "volume", Source: "demo-updater-keys", Target: "/run/updater/keys", ReadOnly: true });
  });

  test("the server always gets the key folder read-only, even when the updater's own mount is writable", () => {
    const cfg = cfgOf({
      keyFile: "/run/updater/key",
      selfMounts: [{ source: "demo-updater-key", target: "/run/updater", readOnly: false }],
    });
    expect(updaterLink(cfg)!.mount.ReadOnly).toBe(true);
  });

  test("tells the server the updater's URL and key file", () => {
    const cfg = cfgOf({
      selfName: "demo-updater",
      port: 3106,
      keyFile: "/run/updater/key",
      selfMounts: [{ source: "demo-updater-key", target: "/run/updater", readOnly: true }],
    });
    expect(updaterLink(cfg)!.env).toEqual(["BOSSMAN_UPDATER_URL=http://demo-updater:3106", "BOSSMAN_UPDATER_KEY_FILE=/run/updater/key"]);
  });

  test("a folder at the base of the filesystem is linked by its own mount target", () => {
    const cfg = cfgOf({
      keyFile: "/key",
      selfMounts: [{ source: "demo-root-key", target: "", readOnly: true }],
    });
    expect(updaterLink(cfg)!.mount.Source).toBe("demo-root-key");
  });
});

describe("launcherInstallEnv", () => {
  test("passes the install's pack volume and install label", () => {
    const cfg = cfgOf({ packVolume: "demo-claude-pack", installLabel: "com.example.install=demo" });
    expect(launcherInstallEnv(cfg)).toEqual(["BOSSMAN_CLAUDE_PACK_VOLUME=demo-claude-pack", "BOSSMAN_INSTALL_LABEL=com.example.install=demo"]);
  });

  test("follows the install's values, not fixed ones", () => {
    const cfg = cfgOf({ packVolume: "other-pack", installLabel: "acme.install=prod" });
    expect(launcherInstallEnv(cfg)).toEqual(["BOSSMAN_CLAUDE_PACK_VOLUME=other-pack", "BOSSMAN_INSTALL_LABEL=acme.install=prod"]);
  });
});

describe("helperRelease", () => {
  const image = (name: string, c: string) => ({ name, digest: digest(c), platformDigest: digest(c) });
  const images = {
    "boss-man-launcher": image("boss-man-launcher", "1"),
    "boss-man-runner": image("boss-man-runner", "2"),
    "boss-man-netguard": image("boss-man-netguard", "3"),
    "boss-man-runner-addons": image("boss-man-runner-addons", "4"),
    "boss-man-server": image("boss-man-server", "5"),
  };
  const release = { version: "0.2.0", images } as unknown as Release;
  const noAddons = { version: "0.2.0", images: { "boss-man-launcher": images["boss-man-launcher"], "boss-man-runner": images["boss-man-runner"], "boss-man-netguard": images["boss-man-netguard"] } } as unknown as Release;

  test("takes the release's version and the three helper digests, naming the plain runner", () => {
    expect(helperRelease(release)).toEqual({
      version: "0.2.0",
      launcher: digest("1"),
      runner: digest("2"),
      netguard: digest("3"),
      runnerName: "boss-man-runner",
    });
  });

  test("returns the digests as they are listed: no registry prefix is added", () => {
    const r = helperRelease(release);
    expect(r.launcher).toBe(digest("1"));
    expect(r.runner).toBe(digest("2"));
    expect(r.netguard).toBe(digest("3"));
  });

  test("uses the add-ons runner digest when asked for and the release lists it", () => {
    expect(helperRelease(release, true)).toEqual({
      version: "0.2.0",
      launcher: digest("1"),
      runner: digest("4"),
      netguard: digest("3"),
      runnerName: "boss-man-runner-addons",
    });
  });

  test("falls back to the plain runner when the release lists no add-ons image", () => {
    const r = helperRelease(noAddons, true);
    expect(r.runner).toBe(digest("2"));
    expect(r.runnerName).toBe("boss-man-runner");
  });

  test("the add-ons runner is only used when asked for", () => {
    expect(helperRelease(release, false).runnerName).toBe("boss-man-runner");
  });

  test("ignores images that are not helpers", () => {
    const r = helperRelease(release);
    expect(Object.keys(r).sort()).toEqual(["launcher", "netguard", "runner", "runnerName", "version"]);
    expect(Object.values(r)).not.toContain(digest("4"));
    expect(Object.values(r)).not.toContain(digest("5"));
  });
});
