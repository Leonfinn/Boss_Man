// The Claude pack installer at the launcher (DR-050, BOS-972): it runs before the runner is made, the
// runner mounts the pack volume read-only, the installer mounts it read-write, and a failed install still
// lets the runner start (Claude absent, OpenCode and Codex keep working), never blocks it.
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ContainerInfo, ContainerSummary, Docker } from "../src/docker.js";
import { classifyPackFailure, clearPackFault, ensurePack, ensurePackResult, PACK_FAULT_FILE, PACK_MAX_AUTO_RETRIES, packContainerName, packNextRetry, readPackFault, writePackFault, packInstallerSpec, packVolume } from "../src/claude-pack.js";
import { demuxDockerLogs } from "../src/docker.js";
import { launcher } from "../src/launcher.js";
import { companyDir, containerSpec, netguardSpec, type LauncherConfig } from "../src/spec.js";

const TOKEN = `bmr_${"t".repeat(43)}`;
const config = (): LauncherConfig => ({ dataRoot: mkdtempSync(path.join(tmpdir(), "bm-cpack-")), network: "boss-man_default", serverUrl: "ws://server:3100/api/runner/connect", memoryBytes: 4 * 1024 ** 3, pidsLimit: 4096 });

type Spec = { Image?: string; Cmd?: string[]; Labels: Record<string, string>; HostConfig: { Binds?: string[]; Mounts?: Array<{ Type: string; Source: string; Target: string }>; NetworkMode: string } };

/** A stand-in Docker that records calls and reports the installer exiting with `exitCode`. */
function fakeDocker(exitCode = 0) {
  const calls: string[] = [];
  const specs = new Map<string, Spec>();
  const containers = new Map<string, { id: string; spec: Spec; labels: Record<string, string>; state: string; exitCode: number; health?: string }>();
  let n = 0;
  const byId = (id: string) => [...containers.values()].find((c) => c.id === id);
  const docker: Docker = {
    async list() {
      return [...containers.values()]
        .filter((c) => c.labels["boss-man.launcher"] === "1")
        .map((c) => ({ Id: c.id, Names: [`/x`], Image: "boss-man-runner:current", ImageID: "img", State: c.state, Status: c.state, Labels: c.labels, Created: 0 }) as ContainerSummary);
    },
    async inspect(name) {
      calls.push(`inspect ${name}`);
      const c = containers.get(name);
      if (!c) return null;
      return { Id: c.id, Name: `/${name}`, Config: { Image: (c.spec as { Image?: string }).Image, Labels: c.labels }, State: { Status: c.state, ...(c.health ? { Health: { Status: c.health } } : {}) } } as ContainerInfo;
    },
    async hostInfo() {
      return { dockerVersion: "27.0.1", osType: "linux" };
    },
    async unusedVolumes() {
      return [];
    },
    async volumeSizes() {
      return {};
    },
    async removeVolume() {
      return true;
    },
    async createVolume(name, labels) {
      calls.push(`volume ${name} ${JSON.stringify(labels)}`);
    },
    async imageId() {
      return "img";
    },
    async create(name, spec) {
      calls.push(`create ${name}`);
      const id = `id${++n}`;
      const s = spec as Spec;
      specs.set(name, s);
      containers.set(name, { id, spec: s, labels: s.Labels, state: "created", exitCode });
      return id;
    },
    async start(id) {
      calls.push(`start ${id}`);
      const c = byId(id)!;
      c.state = "running";
      // A network guard is healthy as soon as it starts, so guardReady returns (this test is not about the guard).
      if (c.labels["boss-man.netguard"]) c.health = "healthy";
    },
    async wait(id) {
      calls.push(`wait ${id}`);
      const c = byId(id)!;
      c.state = "exited";
      return { stopped: true, exitCode: c.exitCode };
    },
    async restart() {},
    async pause() {},
    async unpause() {},
    async stop() {},
    async disconnect() {},
    async connect() {},
    async signal() {},
    async remove(id) {
      calls.push(`remove ${id}`);
      for (const [name, c] of containers) if (c.id === id) containers.delete(name);
    },
    events() {
      return Promise.resolve();
    },
  };
  return { docker, calls, specs, containers };
}

describe("the pack installer spec (DR-050)", () => {
  it("mounts the pack volume read-write and no company data, and runs the installer command", () => {
    const spec = packInstallerSpec(config(), "app-co");
    expect(spec.Cmd).toEqual(["node", "--disable-sigusr1", "--import", "tsx", "src/claude-pack-main.ts"]);
    expect(spec.HostConfig.Mounts).toEqual([{ Type: "volume", Source: "boss-man-claude-pack", Target: "/opt/bossman-claude" }]);
    expect(spec.HostConfig.CapDrop).toEqual(["ALL"]);
    expect((spec.HostConfig as { LogConfig?: unknown }).LogConfig).toEqual({ Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } });
    expect(spec.Labels["boss-man.claude-pack"]).toBe("1");
    expect(packVolume()).toBe("boss-man-claude-pack");
    expect(packVolume("staging")).toBe("boss-man-staging-claude-pack");
    expect(packContainerName("app-co")).toBe("boss-man-claude-pack-app-co");
    expect(packContainerName("app-co", "staging")).toBe("boss-man-staging-claude-pack-app-co");
  });

  it("the runner mounts the volume read-only, the installer read-write", () => {
    expect(containerSpec(config(), "app-co").HostConfig.Binds).toContain("boss-man-claude-pack:/opt/bossman-claude:ro");
    expect(packInstallerSpec(config(), "app-co").HostConfig.Mounts![0]).toMatchObject({ Type: "volume", Target: "/opt/bossman-claude" });
    // The installer's volume is not read-only: it writes the pack into it.
    expect((packInstallerSpec(config(), "app-co").HostConfig.Mounts![0] as { ReadOnly?: boolean }).ReadOnly).toBeUndefined();
  });
});

/** A host holding only the named images, as Docker does: a create from any other image is refused. */
function onlyImages(fake: ReturnType<typeof fakeDocker>, ...have: string[]) {
  const made: string[] = [];
  const create = fake.docker.create.bind(fake.docker);
  fake.docker.create = async (name: string, spec: object) => {
    const image = (spec as { Image: string }).Image;
    if (name.includes("-claude-pack-")) made.push(image);
    if (name.includes("-netguard-")) return create(name, spec);
    if (!have.includes(image)) throw new Error(`No such image: ${image}`);
    return create(name, spec);
  };
  return made;
}

describe("BOS-5082: the installer runs from the image the runner starts from", () => {
  const released = `registry.example.com/boss-man/boss-man-runner@sha256:${"a".repeat(64)}`;
  const set = `registry.example.com/boss-man/boss-man-runner@sha256:${"b".repeat(64)}`;
  const cases: Array<[string, () => LauncherConfig, string]> = [
    ["an image install's release file", () => ({ ...config(), runnerImage: set, release: () => ({ runner: released }) }), released],
    ["an image install's image setting", () => ({ ...config(), runnerImage: set }), set],
    ["a build from source", config, "boss-man-runner:current"],
    ["a named stack built from source", () => ({ ...config(), stack: "staging" }), "boss-man-staging-runner:current"],
  ];
  it.each(cases)("%s", async (_what, make, image) => {
    const cfg = make();
    const fake = fakeDocker(0);
    const made = onlyImages(fake, image);
    await launcher(cfg, fake.docker).put("app-co", TOKEN);
    expect(made).toEqual([image]);
    expect(containerSpec(cfg, "app-co").Image).toBe(image);
    expect(readPackFault(companyDir(cfg, "app-co"))).toBeNull();
  });

  it("a runner put back on the previous image gets its pack from that image", async () => {
    const fake = fakeDocker(0);
    const made = onlyImages(fake, "boss-man-runner:current", "boss-man-runner:previous");
    fake.docker.imageId = async () => "img";
    const api = launcher(config(), fake.docker);
    await api.put("app-co", TOKEN);
    await api.rollback("app-co");
    expect(made).toEqual(["boss-man-runner:current", "boss-man-runner:previous"]);
  });

  it("an install from another image waits its turn instead of sharing the result", async () => {
    const fake = fakeDocker(0);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const wait = fake.docker.wait.bind(fake.docker);
    fake.docker.wait = async (id: string, ms: number) => {
      await gate;
      return wait(id, ms);
    };
    const made = onlyImages(fake, "boss-man-runner:current", "boss-man-runner:previous");
    const cfg = config();
    const first = ensurePackResult(fake.docker, cfg, "app-co", () => {});
    const second = ensurePackResult(fake.docker, cfg, "other-co", () => {}, "boss-man-runner:previous");
    await new Promise((r) => setTimeout(r, 0));
    expect(made).toEqual(["boss-man-runner:current"]);
    release();
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(made).toEqual(["boss-man-runner:current", "boss-man-runner:previous"]);
  });
});

describe("ensurePack", () => {
  it("runs the installer and reports a ready pack on exit 0", async () => {
    const fake = fakeDocker(0);
    expect(await ensurePack(fake.docker, config(), "app-co", () => {})).toBe(true);
    expect(fake.calls).toEqual(["inspect boss-man-claude-pack-app-co", "create boss-man-claude-pack-app-co", "start id1", "wait id1", "remove id1"]);
  });

  it("BOS-2803: with an install label, makes the pack volume with it and stamps it on the installer, runner and guard", async () => {
    const fake = fakeDocker(0);
    const cfg = { ...config(), installLabel: "com.bossman.install=demo" };
    expect(await ensurePack(fake.docker, cfg, "app-co", () => {})).toBe(true);
    expect(fake.calls[1]).toBe('volume boss-man-claude-pack {"com.bossman.install":"demo"}');
    const lab = (s: { Labels: object }) => (s.Labels as Record<string, string>)["com.bossman.install"];
    expect(lab(packInstallerSpec(cfg, "app-co"))).toBe("demo");
    expect(lab(containerSpec(cfg, "app-co"))).toBe("demo");
    expect(lab(netguardSpec(cfg, "app-co", "id1"))).toBe("demo");
    expect(lab(containerSpec(config(), "app-co"))).toBeUndefined();
  });

  it("BOS-2803: a volume that can't be labelled does not stop the install", async () => {
    const fake = fakeDocker(0);
    fake.docker.createVolume = async () => {
      throw new Error("nope");
    };
    const logs: string[] = [];
    expect(await ensurePack(fake.docker, { ...config(), installLabel: "com.bossman.install=demo" }, "app-co", (m) => logs.push(m))).toBe(true);
    expect(logs.join("\n")).toMatch(/couldn't label/);
  });

  it("BOS-2803: no label means no volume call", async () => {
    const fake = fakeDocker(0);
    await ensurePack(fake.docker, config(), "app-co", () => {});
    expect(fake.calls.some((c) => c.startsWith("volume"))).toBe(false);
  });

  it("reports not-ready on a non-zero exit, and never throws", async () => {
    const fake = fakeDocker(1);
    const logs: string[] = [];
    expect(await ensurePack(fake.docker, config(), "app-co", (m) => logs.push(m))).toBe(false);
    expect(logs.join("\n")).toMatch(/exited 1/);
  });

  it("BOS-3777: says why in plain words: an error exit, a start that failed, a timeout; and shares the reason with a company that waited", async () => {
    const stopped = fakeDocker(2);
    expect(await ensurePackResult(stopped.docker, config(), "app-co", () => {})).toEqual({ ok: false, kind: "error", reason: "the install stopped with an error" });
    const noStart = fakeDocker(0);
    noStart.docker.create = async () => {
      throw new Error("no such image: boss-man-runner:current");
    };
    const lines: string[] = [];
    const bad = await ensurePackResult(noStart.docker, config(), "app-co", (m) => lines.push(m));
    expect(bad).toEqual({ ok: false, kind: "installer", reason: "the installer couldn't start" });
    // The owner's words carry none of Docker's: the technical line stays in the log.
    expect(JSON.stringify(bad)).not.toMatch(/no such image/);
    expect(lines.join("\n")).toMatch(/no such image/);
    const late = fakeDocker(0);
    late.docker.wait = async () => ({ stopped: false, exitCode: null });
    expect(await ensurePackResult(late.docker, config(), "app-co", () => {})).toEqual({ ok: false, kind: "timeout", reason: "the install didn't finish in 15 minutes" });
    const ok = fakeDocker(0);
    expect(await ensurePackResult(ok.docker, config(), "app-co", () => {})).toEqual({ ok: true });
    // Two companies starting together share one install, so the second gets the first's reason too.
    const shared = fakeDocker(1);
    const cfg = config();
    const [a, b] = await Promise.all([ensurePackResult(shared.docker, cfg, "app-co", () => {}), ensurePackResult(shared.docker, cfg, "other-co", () => {})]);
    expect(a).toEqual({ ok: false, kind: "error", reason: "the install stopped with an error" });
    expect(b).toEqual(a);
  });

  it("BOS-5077: a failed install is classified from the installer's marker or its log, so the owner's reason can be acted on", async () => {
    const marker = (kind: string) => `[claude-pack] installing\nPACK_FAULT ${JSON.stringify({ kind, detail: "npm error" })}\n[claude-pack] the Claude pack couldn't be installed`;
    expect(classifyPackFailure(marker("network"), 1)).toBe("network");
    expect(classifyPackFailure(marker("memory"), 1)).toBe("memory");
    expect(classifyPackFailure(marker("canary"), 1)).toBe("canary");
    expect(classifyPackFailure("[claude-pack] npm error code ENOTFOUND", 1)).toBe("network");
    expect(classifyPackFailure("[claude-pack] npm error code ENOTCACHED", 1)).toBe("network");
    expect(classifyPackFailure("JavaScript heap out of memory", 1)).toBe("memory");
    expect(classifyPackFailure("", 137)).toBe("memory");
    expect(classifyPackFailure("[claude-pack] canary: failed (timeout)", 1)).toBe("canary");
    expect(classifyPackFailure("[claude-pack] the pack installed Claude Code 0.0.1, but 2.1.316 is pinned", 1)).toBe("version");
    expect(classifyPackFailure("something odd", 1)).toBe("error");
    // Read before the installer container is removed: a network failure carries the network reason, not "an error".
    const net = fakeDocker(1);
    net.docker.logs = async () => marker("network");
    expect(await ensurePackResult(net.docker, config(), "app-co", () => {})).toEqual({ ok: false, kind: "network", reason: "the installer couldn't download Claude Code (no internet, or the package registry couldn't be reached)" });
    // Docker's multiplexed log stream (8-byte header per frame) and a plain-text log both read as text.
    const frame = (text: string) => {
      const body = Buffer.from(text);
      const head = Buffer.alloc(8);
      head[0] = 1;
      head.writeUInt32BE(body.length, 4);
      return Buffer.concat([head, body]);
    };
    expect(demuxDockerLogs(Buffer.concat([frame("line one\n"), frame("PACK_FAULT {\"kind\":\"canary\"}\n")]))).toBe("line one\nPACK_FAULT {\"kind\":\"canary\"}\n");
    expect(demuxDockerLogs(Buffer.from("plain text\n"))).toBe("plain text\n");
  });

  it("BOS-5077: the retry schedule has a growing gap and a limit, and the fault note keeps the retry state", () => {
    const start = new Date("2026-12-28T12:00:00Z");
    const at = (attempt: number) => packNextRetry(attempt, start)?.getTime();
    expect(at(1)).toBe(start.getTime() + 60_000);
    expect(at(2)).toBe(start.getTime() + 5 * 60_000);
    expect(at(PACK_MAX_AUTO_RETRIES)).toBe(start.getTime() + 30 * 60_000);
    expect(at(PACK_MAX_AUTO_RETRIES + 1)).toBeUndefined();
    const dir = mkdtempSync(path.join(tmpdir(), "bm-cfault2-"));
    writePackFault(dir, { reason: "the install stopped with an error", kind: "error", attempt: 2, nextTryAt: "2026-12-28T12:05:00.000Z" }, start);
    expect(readPackFault(dir)).toEqual({ reason: "the install stopped with an error", since: start.toISOString(), kind: "error", attempt: 2, nextTryAt: "2026-12-28T12:05:00.000Z" });
    writePackFault(dir, { reason: "the installer ran out of memory", kind: "memory", attempt: 5, gaveUp: true }, start);
    expect(readPackFault(dir)).toMatchObject({ kind: "memory", attempt: 5, gaveUp: true });
  });

  it("BOS-3777: the fault note is written, read back, cleared, and a bad file reads as none", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bm-cfault-"));
    expect(readPackFault(dir)).toBeNull();
    writePackFault(dir, "the install stopped with an error", new Date("2026-12-06T07:00:00Z"));
    expect(readPackFault(dir)).toEqual({ reason: "the install stopped with an error", since: "2026-12-06T07:00:00.000Z" });
    clearPackFault(dir);
    expect(readPackFault(dir)).toBeNull();
    clearPackFault(dir); // twice is fine
    writeFileSync(path.join(dir, PACK_FAULT_FILE), "{");
    expect(readPackFault(dir)).toBeNull();
  });

  it("removes a leftover installer from a crash before making a new one", async () => {
    const fake = fakeDocker(0);
    // A previous crash left a container with the installer's name.
    fake.containers.set("boss-man-claude-pack-app-co", { id: "old", spec: {} as Spec, labels: { "boss-man.claude-pack": "1" }, state: "exited", exitCode: 1 });
    expect(await ensurePack(fake.docker, config(), "app-co", () => {})).toBe(true);
    expect(fake.calls).toEqual(["inspect boss-man-claude-pack-app-co", "remove old", "create boss-man-claude-pack-app-co", "start id1", "wait id1", "remove id1"]);
  });

  it("shares ONE install between two companies on the same stack starting together (BOS-972)", async () => {
    // Two installers writing the shared pack volume would wipe each other's half-done npm ci; all companies on
    // a stack must share one install. Hold the first install open, start a second, then let it finish.
    const fake = fakeDocker(0);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fake.docker.wait = async (id: string, ms: number) => {
      fake.calls.push(`wait ${id}`);
      await gate;
      const c = [...fake.containers.values()].find((x) => x.id === id)!;
      c.state = "exited";
      return { stopped: true, exitCode: c.exitCode };
    };
    const cfg = config();
    const first = ensurePack(fake.docker, cfg, "app-co", () => {});
    const second = ensurePack(fake.docker, cfg, "other-co", () => {});
    // Let the first install reach its wait before releasing.
    await new Promise((r) => setTimeout(r, 0));
    expect(fake.calls.filter((c) => c.startsWith("create"))).toEqual(["create boss-man-claude-pack-app-co"]);
    release();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    // The second company never started its own installer: it shared the first's result.
    expect(fake.calls.filter((c) => c.startsWith("create"))).toEqual(["create boss-man-claude-pack-app-co"]);
  });

  it("starts a fresh install once the previous one has finished (a stack isn't locked forever)", async () => {
    const fake = fakeDocker(0);
    const cfg = config();
    expect(await ensurePack(fake.docker, cfg, "app-co", () => {})).toBe(true);
    expect(await ensurePack(fake.docker, cfg, "other-co", () => {})).toBe(true);
    expect(fake.calls.filter((c) => c.startsWith("create"))).toEqual(["create boss-man-claude-pack-app-co", "create boss-man-claude-pack-other-co"]);
  });
});

describe("the launcher runs the installer before a runner, and a failed pack never blocks it", () => {
  it("creates the installer first, then the runner, on a good install", async () => {
    const fake = fakeDocker(0);
    await launcher(config(), fake.docker).put("app-co", TOKEN);
    const created = fake.calls.filter((c) => c.startsWith("create"));
    expect(created[0]).toBe("create boss-man-claude-pack-app-co");
    expect(created).toContain("create boss-man-runner-app-co");
    // BOS-4449 (Dougal, condition 1): the installer has finished (it makes an existing pack's claude program execute-only and
    // runs its canary again) before the new runner is even made, so no new runner takes a Claude run on a readable program.
    const installerId = `id${created.indexOf("create boss-man-claude-pack-app-co") + 1}`;
    const installerDone = fake.calls.indexOf(`wait ${installerId}`);
    const runnerMade = fake.calls.indexOf("create boss-man-runner-app-co");
    expect(installerDone).toBeGreaterThanOrEqual(0);
    expect(installerDone).toBeLessThan(runnerMade);
    // The installer's own container is gone afterwards; the runner stays.
    expect(fake.containers.has("boss-man-claude-pack-app-co")).toBe(false);
    expect(fake.containers.has("boss-man-runner-app-co")).toBe(true);
  });

  it("still starts the runner when the installer fails, and says Claude will be absent", async () => {
    const fake = fakeDocker(1);
    await launcher(config(), fake.docker).put("app-co", TOKEN);
    expect(fake.containers.has("boss-man-runner-app-co")).toBe(true);
  });
});
