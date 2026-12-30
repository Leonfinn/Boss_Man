// The runner has no Docker socket, so the launcher passes it the daemon's version, OS type and hashed persistent ID (DR-049 point 1, BOS-5083).
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dockerClient, hashDockerHostId } from "../src/docker.js";
import { containerSpec, type LauncherConfig } from "../src/spec.js";

const base: LauncherConfig = { dataRoot: "/mnt/data", network: "boss-man_default", serverUrl: "ws://server:3100/api/runner/connect", memoryBytes: 4 * 1024 ** 3, pidsLimit: 4096 };
const RAW_DOCKER_ID = "ABCD:1234:EF56:7890:EXAMPLE-DAEMON-ID";
const EXPECTED_HASH = createHash("sha256").update(`boss-man-host-v1:${RAW_DOCKER_ID}`).digest("hex").slice(0, 32);

let cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups = [];
});

async function fakeDocker(infoBody: unknown) {
  const dir = mkdtempSync(path.join(tmpdir(), "kit-launcher-info-"));
  const sock = path.join(dir, "docker.sock");
  const server = http.createServer((req, res) => {
    if (req.url === "/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(infoBody));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  return dockerClient(sock);
}

describe("hashDockerHostId and hostInfo (BOS-5083)", () => {
  it("hashes a non-empty Docker daemon ID with domain separation and rejects empty or unknown values", () => {
    expect(hashDockerHostId(RAW_DOCKER_ID)).toBe(EXPECTED_HASH);
    expect(hashDockerHostId(`  ${RAW_DOCKER_ID}  `)).toBe(EXPECTED_HASH);
    expect(EXPECTED_HASH).toMatch(/^[0-9a-f]{32}$/);
    expect(EXPECTED_HASH).not.toContain(RAW_DOCKER_ID);
    for (const bad of [undefined, null, "", "   ", "unknown", "UNKNOWN", 12345]) {
      expect(hashDockerHostId(bad)).toBeNull();
    }
  });

  it("reads Docker GET /info ID, returns only the hashed hostId, and omits it when ID is absent", async () => {
    const withId = await fakeDocker({ ID: RAW_DOCKER_ID, ServerVersion: "29.10.2", OSType: "linux" });
    const info = await withId.hostInfo();
    expect(info).toEqual({ dockerVersion: "29.10.2", osType: "linux", hostId: EXPECTED_HASH });
    expect(JSON.stringify(info)).not.toContain(RAW_DOCKER_ID);

    const withoutId = await fakeDocker({ ServerVersion: "29.10.2", OSType: "linux" });
    expect(await withoutId.hostInfo()).toEqual({ dockerVersion: "29.10.2", osType: "linux" });

    const emptyId = await fakeDocker({ ID: "   ", ServerVersion: "29.10.2", OSType: "linux" });
    expect(await emptyId.hostInfo()).toEqual({ dockerVersion: "29.10.2", osType: "linux" });
  });
});

describe("the runner's platform environment", () => {
  it("passes the daemon's Docker version, OS type and hashed hostId (never a malformed or raw ID)", () => {
    const env = containerSpec(base, "acme", undefined, { dockerVersion: "27.0.1", osType: "linux", hostId: EXPECTED_HASH }).Env;
    expect(env).toContain("BOSSMAN_HOST_DOCKER=27.0.1");
    expect(env).toContain("BOSSMAN_HOST_OS=linux");
    expect(env).toContain(`BOSSMAN_HOST_ID=${EXPECTED_HASH}`);
    expect(env.join("\n")).not.toContain(RAW_DOCKER_ID);

    const badEnv = containerSpec(base, "acme", undefined, { dockerVersion: "27.0.1", osType: "linux", hostId: RAW_DOCKER_ID }).Env;
    expect(badEnv.some((e) => e.startsWith("BOSSMAN_HOST_ID="))).toBe(false);
    expect(badEnv.join("\n")).not.toContain(RAW_DOCKER_ID);
  });
  it("passes nothing when the daemon wouldn't say", () => {
    const env = containerSpec(base, "acme", undefined, null).Env;
    expect(env.some((e) => e.startsWith("BOSSMAN_HOST_"))).toBe(false);
  });
});
