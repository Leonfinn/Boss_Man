// BOS-4100: every container the launcher creates carries the 30 MB log cap (3 files of 10 MB). Docker's default keeps every line for
// ever, and a guard fault can repeat a line every 15 seconds. Reads the create request itself, the body sent to Docker.
import { describe, expect, it } from "vitest";
import { packInstallerSpec } from "../src/claude-pack.js";
import { probeSpec } from "../src/legacy-volumes.js";
import { containerSpec, netguardSpec, LOG_CONFIG, type LauncherConfig } from "../src/spec.js";

const cfg: LauncherConfig = { dataRoot: "/data", network: "boss-man_default", serverUrl: "ws://server:3100/api/runner/connect", memoryBytes: 4 * 1024 ** 3, pidsLimit: 4096 };
const CAP = { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } };

describe("launcher containers cap their log", () => {
  it("the cap is 3 files of 10 MB", () => {
    expect(LOG_CONFIG).toEqual(CAP);
  });

  it("a company's network guard is created with the cap", () => {
    expect(netguardSpec(cfg, "app-co", "abc").HostConfig.LogConfig).toEqual(CAP);
  });

  it("a runner, the pack installer and the volume probe are created with the same cap", () => {
    expect(containerSpec(cfg, "app-co").HostConfig.LogConfig).toEqual(CAP);
    expect(packInstallerSpec(cfg, "app-co").HostConfig.LogConfig).toEqual(CAP);
    expect((probeSpec("img", "a".repeat(64)) as { HostConfig: { LogConfig: unknown } }).HostConfig.LogConfig).toEqual(CAP);
  });
});
