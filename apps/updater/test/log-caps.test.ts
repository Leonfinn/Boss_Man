// BOS-4100: every container the updater creates carries the 30 MB log cap (3 files of 10 MB), including the launcher and the next
// updater it re-creates at an update: compose gave the first ones a cap, and a re-created one would otherwise lose it.
// Reads the create request body, which is what Docker receives.
import { describe, expect, test } from "vitest";
import { packInstallerSpec } from "../src/pack.js";
import { colourSpec, guardCheckSpec, launcherSpec, LOG_CONFIG, migrateSpec, updaterSpec, type SwapReady } from "../src/spec.js";
import { HELPER_CFG, swapConfig } from "./fake-daemon.js";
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
