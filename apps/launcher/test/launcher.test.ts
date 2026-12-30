import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerError } from "../src/docker.js";
import type { ContainerInfo, ContainerSummary, Docker } from "../src/docker.js";
import { launcher, launcherServer } from "../src/launcher.js";
import { PACK_MAX_AUTO_RETRIES, readPackFault, readPackRetryState } from "../src/claude-pack.js";
import { containerSpec, netguardSpec, parseAgentHistoryDays, parseAllow, parseCheckSlots, parseCpuLanes, parseCpuShares, parseCpus, parseGuardMode, parseMemory, parseOpencodeMaxDbGb, parseOpencodeSessionDays, parseOpencodeTotalMaxGb, parsePackageImportMethod, parsePids, parsePnpmStoreDir, parseStack, parseTrusted, serverAddress, stackFromInstall, type LauncherConfig } from "../src/spec.js";

const KEY = "k".repeat(43);
const TOKEN = `bmr_${"t".repeat(43)}`;

/** A stand-in Docker that keeps containers in memory and records each call. */
function fakeDocker() {
  const containers = new Map<string, { id: string; labels: Record<string, string>; spec: unknown; state: string; imageId: string; startedAt: number; health?: string; exitCode?: number; networks: Set<string> }>();
  const fail = { guard: false, nft: false, bad: false, hang: false, slow: false, connect: false, pack: false, pause: false, guardImage: false, noPrevious: false };
  /** BOS-576: for each runner start, whether it was on a network then, and whether a guard was in its namespace and healthy when it joined one. */
  const timeline: string[] = [];
  const byId = (id: string) => [...containers.values()].find((c) => c.id === id);
  const guardReadyFor = (runnerId: string) => [...containers.values()].some((g) => g.labels["boss-man.netguard"] && g.state === "running" && g.health === "healthy" && (g.spec as { HostConfig: { NetworkMode: string } }).HostConfig.NetworkMode === `container:${runnerId}`);
  let clock = 0;
  const image = { current: "img1", previous: "img0" };
  const calls: string[] = [];
  let n = 0;
  const docker: Docker = {
    async list(label) {
      calls.push(`list ${label}`);
      const [k, v] = label.split("=");
      return [...containers.entries()]
        .filter(([, c]) => c.labels[k!] === v)
        .map(([name, c]) => ({ Id: c.id, Names: [`/${name}`], Image: "boss-man-runner:current", ImageID: c.imageId, State: c.state, Status: c.state, Labels: c.labels, Created: 0 }) as ContainerSummary);
    },
    async inspect(name) {
      calls.push(`inspect ${name}`);
      const c = containers.get(name);
      return c ? ({ Id: c.id, Name: `/${name}`, Image: c.imageId, Config: { Image: (c.spec as { Image?: string }).Image, Labels: c.labels, Env: (c.spec as { Env?: string[] }).Env }, HostConfig: (c.spec as { HostConfig?: ContainerInfo["HostConfig"] }).HostConfig, Mounts: ((c.spec as { HostConfig?: { Binds?: string[] } }).HostConfig?.Binds ?? []).map((b) => ({ Source: b.split(":")[0] })), State: { Status: c.state, StartedAt: new Date(c.startedAt).toISOString(), ExitCode: c.exitCode, ...(c.health ? { Health: { Status: c.health } } : {}) }, NetworkSettings: { Networks: Object.fromEntries([...c.networks].map((n) => [n, {}])) } } as ContainerInfo) : null;
    },
    async createVolume() {},
    async unusedVolumes() {
      return [];
    },
    async volumeSizes() {
      return {};
    },
    async removeVolume() {
      return true;
    },
    async hostInfo() {
      return { dockerVersion: "27.0.1", osType: "linux" };
    },
    async imageId(ref) {
      if (fail.guardImage && ref.includes("netguard")) return null;
      if (ref.endsWith(":previous")) return fail.noPrevious ? null : image.previous;
      return image.current;
    },
    async pause(id) {
      calls.push(`pause ${id}`);
      if (fail.pause) throw new DockerError(500, "Pausing the runner failed: cgroups: freezer not supported");
      for (const c of containers.values()) if (c.id === id) c.state = "paused";
    },
    async unpause(id) {
      calls.push(`unpause ${id}`);
      for (const c of containers.values()) if (c.id === id) c.state = "running";
    },
    async stop(id) {
      calls.push(`stop ${id}`);
      for (const c of containers.values()) if (c.id === id) c.state = "exited";
    },
    async create(name, spec) {
      calls.push(`create ${name}`);
      if (fail.guard && name.includes("netguard")) throw new Error("no such image");
      if (fail.slow) await new Promise((r) => setTimeout(r, 5));
      if (containers.has(name)) throw new Error(`409 name conflict: ${name}`);
      const id = `id${++n}`;
      const mode = (spec as { HostConfig: { NetworkMode: string } }).HostConfig.NetworkMode;
      const specImage = (spec as { Image?: string }).Image;
      containers.set(name, { id, labels: (spec as { Labels: Record<string, string> }).Labels, spec, state: "created", imageId: specImage?.endsWith(":previous") ? image.previous : image.current, startedAt: 0, networks: new Set(mode.startsWith("container:") ? [] : [mode]) });
      return id;
    },
    async start(id) {
      calls.push(`start ${id}`);
      for (const c of containers.values()) {
        if (c.id !== id) continue;
        Object.assign(c, { state: "running", startedAt: ++clock * 1000 });
        if (c.labels["boss-man.netguard"]) Object.assign(c, fail.nft ? { state: "exited", exitCode: 3 } : fail.bad ? { state: "exited", exitCode: 4 } : fail.hang ? { health: "starting" } : { health: "healthy" });
        // The Claude pack installer (DR-050) is a one-shot: it runs and exits at once, never a "runner start".
        else if (c.labels["boss-man.claude-pack"]) Object.assign(c, { state: "exited", exitCode: fail.pack ? 1 : 0 });
        // A runner starting on a network is reachable at once: its guard (if any) is in its old namespace.
        else timeline.push(c.networks.size ? `runner ${id} started on a network` : `runner ${id} started off the network`);
      }
    },
    // The one-shot installer's exit: the fake records it as stopped at once, so ensurePack sees its exit code.
    async wait(id) {
      calls.push(`wait ${id}`);
      const c = byId(id);
      return { stopped: true, exitCode: c?.exitCode ?? 0 };
    },
    async restart(id) {
      calls.push(`restart ${id}`);
      for (const c of containers.values()) {
        if (c.id !== id) continue;
        Object.assign(c, { state: "running", startedAt: ++clock * 1000 });
        if (!c.labels["boss-man.netguard"]) timeline.push(c.networks.size ? `runner ${id} started on a network` : `runner ${id} started off the network`);
      }
    },
    async disconnect(network, id) {
      calls.push(`disconnect ${id}`);
      byId(id)?.networks.delete(network);
    },
    async connect(network, id) {
      calls.push(`connect ${id}`);
      if (fail.connect) throw new DockerError(500, "Connecting the runner to its network failed: boom");
      timeline.push(guardReadyFor(id) ? `runner ${id} connected, guarded` : `runner ${id} connected, unguarded`);
      byId(id)?.networks.add(network);
    },
    async signal(id, sig) {
      calls.push(`signal ${id} ${sig}`);
    },
    async remove(id) {
      calls.push(`remove ${id}`);
      for (const [name, c] of containers) if (c.id === id) containers.delete(name);
    },
    // BOS-335: the launcher watches Docker events; this fake's stream stays open until aborted (tested in guard-events.test.ts).
    events(_filter, _since, _onEvent, _onError, signal: AbortSignal) {
      return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  };
  return { docker, containers, calls, image, fail, timeline };
}

const config = (): LauncherConfig => ({ dataRoot: mkdtempSync(path.join(tmpdir(), "bm-launch-")), network: "boss-man_default", serverUrl: "ws://server:3100/api/runner/connect", memoryBytes: 4 * 1024 ** 3, pidsLimit: 4096, guardReadyMs: 300 });

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function serve() {
  const cfg = config();
  const fake = fakeDocker();
  const log: Array<Record<string, unknown>> = [];
  const server = launcherServer(launcher(cfg, fake.docker), Buffer.from(KEY), (e) => log.push(e));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  close = () => new Promise((r) => server.close(() => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, p: string, body?: unknown, key: string | null = KEY) =>
    fetch(`${base}${p}`, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { cfg, ...fake, log, call };
}

describe("the runner launcher (R55)", () => {
  it("builds exactly the fixed, locked-down container", () => {
    expect(containerSpec({ dataRoot: "/mnt/data", network: "boss-man_default", serverUrl: "ws://server:3100/api/runner/connect", memoryBytes: 4294967296, pidsLimit: 4096 }, "app-co")).toEqual({
      Image: "boss-man-runner:current",
      User: "1000:1000",
      Env: ["BOSSMAN_URL=ws://server:3100/api/runner/connect", "BOSSMAN_RUNNER_TOKEN_FILE=/run/secrets/runner_token", "BOSSMAN_CLAUDE_PACK=/opt/bossman-claude"],
      Labels: { "boss-man.launcher": "1", "boss-man.company": "app-co" },
      HostConfig: {
        Binds: [
          "/mnt/data/companies/app-co/workspaces:/home/node/workspaces",
          "/mnt/data/companies/app-co/runner-data:/home/node/runner-data",
          "/mnt/data/companies/app-co/claude:/home/node/.claude",
          "/mnt/data/companies/app-co/opencode:/home/node/.local/share/opencode",
          "/mnt/data/companies/app-co/runner.token:/run/secrets/runner_token:ro",
          "boss-man-claude-pack:/opt/bossman-claude:ro",
        ],
        NetworkMode: "boss-man_default",
        CapDrop: ["ALL"],
        CapAdd: [],
        SecurityOpt: ["no-new-privileges:true"],
        Privileged: false,
        Devices: [],
        PidMode: "",
        IpcMode: "private",
        UTSMode: "",
        PidsLimit: 4096,
        Init: true,
        Memory: 4294967296,
        MemorySwap: 4294967296,
        OomScoreAdj: 500,
        LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
        CpuShares: 512,
        RestartPolicy: { Name: "unless-stopped" },
      },
    });
    // BOS-412: weight can be changed, and a hard cap is only set when asked for.
    expect(containerSpec({ ...config(), cpuShares: 256, cpus: 1.5 }, "app-co").HostConfig).toMatchObject({ CpuShares: 256, NanoCpus: 1_500_000_000 });
    expect(containerSpec(config(), "app-co").HostConfig).not.toHaveProperty("NanoCpus");
    expect(containerSpec({ ...config(), checkSlots: 2 }, "app-co").Env).toContain("BOSSMAN_CHECK_SLOTS=2");
    expect(containerSpec({ ...config(), checkSlots: 1 }, "app-co").Env.join()).not.toContain("BOSSMAN_CHECK_SLOTS");
    // BOS-568: the shared pnpm store is only set when the operator asks for another place, and it must stay
    // under the workspaces volume (the runner's only writable one), or it would land on the root disk.
    expect(containerSpec({ ...config(), pnpmStoreDir: "/home/node/workspaces/big/pnpm" }, "app-co").Env).toContain("PNPM_STORE_DIR=/home/node/workspaces/big/pnpm");
    expect(containerSpec(config(), "app-co").Env.join()).not.toContain("PNPM_STORE_DIR");
    expect([parsePnpmStoreDir(undefined), parsePnpmStoreDir("  "), parsePnpmStoreDir("/home/node/workspaces/big/pnpm/")]).toEqual([undefined, undefined, "/home/node/workspaces/big/pnpm"]);
    expect(() => parsePnpmStoreDir("pnpm-store")).toThrow();
    expect(() => parsePnpmStoreDir("relative/pnpm")).toThrow();
    expect(() => parsePnpmStoreDir("/big/../etc")).toThrow();
    expect(() => parsePnpmStoreDir("/big/pnpm")).toThrow(/under/);
    expect(() => parsePnpmStoreDir("/home/node/workspaces-other")).toThrow(/under/);
    expect(() => parsePnpmStoreDir("/tmp/pnpm-store")).toThrow(/under/);
    // BOS-633: the volume's own root is refused too: the fence would grant the whole volume, and the gate store
    // (/home/node/workspaces-gate) would sit on the root disk.
    expect(() => parsePnpmStoreDir("/home/node/workspaces")).toThrow(/root/);
    expect(() => parsePnpmStoreDir("/home/node/workspaces/")).toThrow(/root/);
    expect(() => parsePnpmStoreDir("/")).toThrow();
    expect([parseCheckSlots(undefined), parseCheckSlots(""), parseCheckSlots("2")]).toEqual([1, 1, 2]);
    expect(() => parseCheckSlots("0")).toThrow();
    expect(() => parseCheckSlots("lots")).toThrow();
    // BOS-616: the OpenCode session retention reaches the runner only when set; 0 (age-based clean-up off) is passed on too.
    expect(containerSpec(config(), "app-co").Env.join()).not.toContain("BOSSMAN_OPENCODE_SESSION_DAYS");
    expect(containerSpec({ ...config(), opencodeSessionDays: 0 }, "app-co").Env).toContain("BOSSMAN_OPENCODE_SESSION_DAYS=0");
    expect([parseOpencodeSessionDays(undefined), parseOpencodeSessionDays(" "), parseOpencodeSessionDays("0"), parseOpencodeSessionDays("30")]).toEqual([undefined, undefined, 0, 30]);
    // BOS-3475: the same for the Claude transcript keep-for in agents' homes.
    expect(containerSpec(config(), "app-co").Env.join()).not.toContain("BOSSMAN_AGENT_HISTORY_DAYS");
    expect(containerSpec({ ...config(), agentHistoryDays: 30 }, "app-co").Env).toContain("BOSSMAN_AGENT_HISTORY_DAYS=30");
    expect([parseAgentHistoryDays(undefined), parseAgentHistoryDays("0"), parseAgentHistoryDays("30")]).toEqual([undefined, 0, 30]);
    expect(() => parseAgentHistoryDays("soon")).toThrow(/BOSSMAN_AGENT_HISTORY_DAYS/);
    expect(() => parseOpencodeSessionDays("-1")).toThrow();
    expect(() => parseOpencodeSessionDays("two weeks")).toThrow();
    // BOS-4049: the OpenCode per-database size cap reaches the runner only when set; 0 (size cap off) is passed on too.
    expect(containerSpec(config(), "app-co").Env.join()).not.toContain("BOSSMAN_OPENCODE_MAX_DB_GB");
    expect(containerSpec({ ...config(), opencodeMaxDbGb: 0 }, "app-co").Env).toContain("BOSSMAN_OPENCODE_MAX_DB_GB=0");
    expect(containerSpec({ ...config(), opencodeMaxDbGb: 15 }, "app-co").Env).toContain("BOSSMAN_OPENCODE_MAX_DB_GB=15");
    expect([parseOpencodeMaxDbGb(undefined), parseOpencodeMaxDbGb(" "), parseOpencodeMaxDbGb("0"), parseOpencodeMaxDbGb("15")]).toEqual([undefined, undefined, 0, 15]);
    expect(() => parseOpencodeMaxDbGb("-1")).toThrow();
    expect(() => parseOpencodeMaxDbGb("2.5")).toThrow();
    expect(() => parseOpencodeMaxDbGb("1025")).toThrow();
    // BOS-4776: the combined OpenCode database limit reaches the runner only when set; 0 (limit off) is passed on too.
    expect(containerSpec(config(), "app-co").Env.join()).not.toContain("BOSSMAN_OPENCODE_TOTAL_MAX_GB");
    expect(containerSpec({ ...config(), opencodeTotalMaxGb: 0 }, "app-co").Env).toContain("BOSSMAN_OPENCODE_TOTAL_MAX_GB=0");
    expect(containerSpec({ ...config(), opencodeTotalMaxGb: 35 }, "app-co").Env).toContain("BOSSMAN_OPENCODE_TOTAL_MAX_GB=35");
    expect([parseOpencodeTotalMaxGb(undefined), parseOpencodeTotalMaxGb(" "), parseOpencodeTotalMaxGb("0"), parseOpencodeTotalMaxGb("35")]).toEqual([undefined, undefined, 0, 35]);
    expect(() => parseOpencodeTotalMaxGb("-1")).toThrow();
    expect(() => parseOpencodeTotalMaxGb("2.5")).toThrow();
    expect(() => parseOpencodeTotalMaxGb("1025")).toThrow();
    // BOS-3871: CPU lanes for queued checks reach the company runner only when switched on; a typo is refused, not read as off.
    expect(containerSpec(config(), "app-co").Env.join()).not.toContain("BOSSMAN_CHECK_CPU_LANES");
    expect(containerSpec({ ...config(), cpuLanes: "on" }, "app-co").Env).toContain("BOSSMAN_CHECK_CPU_LANES=on");
    expect([parseCpuLanes(undefined), parseCpuLanes(" "), parseCpuLanes("off"), parseCpuLanes("ON")]).toEqual([undefined, undefined, undefined, "on"]);
    expect(() => parseCpuLanes("yes")).toThrow(/on or off/);
    // BOS-3938: the hard links' off switch reaches the runner under pnpm's own name, only when set; a method pnpm doesn't know is refused.
    expect(containerSpec(config(), "app-co").Env.join()).not.toContain("package_import_method");
    expect(containerSpec({ ...config(), packageImportMethod: "auto" }, "app-co").Env).toContain("npm_config_package_import_method=auto");
    expect([parsePackageImportMethod(undefined), parsePackageImportMethod(" "), parsePackageImportMethod(" Auto ")]).toEqual([undefined, undefined, "auto"]);
    expect(["auto", "hardlink", "copy", "clone", "clone-or-copy"].map(parsePackageImportMethod)).toEqual(["auto", "hardlink", "copy", "clone", "clone-or-copy"]);
    expect(() => parsePackageImportMethod("hardlnk")).toThrow(/BOSSMAN_PACKAGE_IMPORT_METHOD should be one of auto, hardlink/);
    expect(() => parsePackageImportMethod("off")).toThrow(/should be one of/);
    expect(parseCpuShares(undefined)).toBe(512);
    expect(parseCpuShares("1024")).toBe(1024);
    expect(() => parseCpuShares("1")).toThrow();
    expect(() => parseCpuShares("lots")).toThrow();
    expect(parseCpus(undefined)).toBeUndefined();
    expect(parseCpus("0")).toBeUndefined();
    expect(parseCpus("2")).toBe(2);
    expect(parseCpus("0.5")).toBe(0.5);
    expect(() => parseCpus("-1")).toThrow();
    expect(() => parseCpus("0.001")).toThrow();
    expect(() => parseCpus("many")).toThrow();
    const cfg = config();
    expect(() => containerSpec({ ...cfg, network: "host" }, "app-co")).toThrow();
    expect(() => containerSpec(cfg, "../etc")).toThrow();
    expect(parseMemory("4g")).toBe(4294967296);
    expect(parseMemory("512m")).toBe(536870912);
    expect(() => parseMemory("lots")).toThrow();
    expect(parsePids(undefined)).toBe(4096);
    expect(parsePids("8192")).toBe(8192);
    expect(() => parsePids("lots")).toThrow();
    expect(() => parsePids("10")).toThrow();
  });

  it("writes the token, creates and starts the runner, and recreates it on a second call", async () => {
    const s = await serve();
    const res = await s.call("PUT", "/runners/app-co", { token: TOKEN });
    expect(res.status).toBe(200);
    const file = path.join(s.cfg.dataRoot, "companies/app-co/runner.token");
    expect(readFileSync(file, "utf8")).toBe(TOKEN);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const sub of ["workspaces", "runner-data", "claude", "opencode"]) expect(existsSync(path.join(s.cfg.dataRoot, "companies/app-co", sub))).toBe(true);
    // BOS-576: off the network before it starts, on it only after the guard is healthy; then the guard is woken.
    // DR-050: the Claude pack installer (a one-shot) runs first, before the runner is made.
    // BOS-4032: before the runner is made, its own runners are listed so every runner is sized together against the host.
    expect(s.calls).toEqual(["inspect boss-man-claude-pack-app-co", "create boss-man-claude-pack-app-co", "start id1", "wait id1", "remove id1", "inspect boss-man-runner-app-co", "list boss-man.launcher=1", "create boss-man-runner-app-co", "disconnect id2", "start id2", "inspect boss-man-netguard-app-co", "create boss-man-netguard-app-co", "start id3", "inspect boss-man-netguard-app-co", "inspect boss-man-runner-app-co", "connect id2", "inspect boss-man-netguard-app-co", "signal id3 USR1"]);

    await s.call("PUT", "/runners/app-co", { token: TOKEN });
    expect(s.calls.slice(18)).toEqual(["inspect boss-man-claude-pack-app-co", "create boss-man-claude-pack-app-co", "start id4", "wait id4", "remove id4", "inspect boss-man-runner-app-co", "remove id2", "list boss-man.launcher=1", "create boss-man-runner-app-co", "disconnect id5", "start id5", "inspect boss-man-netguard-app-co", "remove id3", "create boss-man-netguard-app-co", "start id6", "inspect boss-man-netguard-app-co", "inspect boss-man-runner-app-co", "connect id5", "inspect boss-man-netguard-app-co", "signal id6 USR1"]);
    expect(await (await s.call("GET", "/runners")).json()).toEqual([{ slug: "app-co", state: "running", status: "running", image: "boss-man-runner:current", current: true, guard: "on", packInstalled: true }]);

    // Every call is logged, never the token.
    expect(s.log.map((e) => [e.method, e.path, e.status])).toContainEqual(["PUT", "/runners/app-co", 200]);
    expect(JSON.stringify(s.log)).not.toContain(TOKEN);
  });

  it("refuses a missing or wrong key, bad slugs, extra fields and other calls", async () => {
    const s = await serve();
    expect((await s.call("GET", "/runners", undefined, null)).status).toBe(401);
    expect((await s.call("GET", "/runners", undefined, "x".repeat(43))).status).toBe(401);
    expect((await s.call("PUT", "/runners/App_Co", { token: TOKEN })).status).toBe(400);
    expect((await s.call("PUT", "/runners/..%2Fetc", { token: TOKEN })).status).toBe(400);
    expect((await s.call("PUT", `/runners/${"a".repeat(41)}`, { token: TOKEN })).status).toBe(400);
    expect((await s.call("PUT", "/runners/app-co", { token: TOKEN, image: "alpine" })).status).toBe(400);
    expect((await s.call("PUT", "/runners/app-co", { token: TOKEN, HostConfig: { Privileged: true } })).status).toBe(400);
    expect((await s.call("PUT", "/runners/app-co", { token: "not a token" })).status).toBe(400);
    expect((await s.call("PUT", "/runners/app-co?image=alpine", { token: TOKEN })).status).toBe(400);
    expect((await s.call("POST", "/containers/create", {})).status).toBe(404);
    expect((await s.call("DELETE", "/runners")).status).toBe(405);
    expect(s.calls.filter((c) => c.startsWith("create"))).toEqual([]);
  });

  it("won't touch a container it didn't make, and removes its own without the data", async () => {
    const s = await serve();
    s.containers.set("boss-man-runner-app-co", { id: "theirs", labels: {}, spec: {}, state: "running", imageId: "x", startedAt: 0, networks: new Set() });
    const refused = await s.call("PUT", "/runners/app-co", { token: TOKEN });
    expect(refused.status).toBe(409);
    // BOS-3769: the owner is told a program already uses the name and what to do, not the container's name.
    const words = (await refused.json()) as { error: string };
    expect(words.error).toContain("already uses the name Boss Man needs for app-co's runner");
    expect(words.error).toContain("Rename or remove it, then press Start again");
    expect(words.error).not.toContain("container called");
    expect((await s.call("POST", "/runners/app-co/restart")).status).toBe(409);
    expect((await s.call("DELETE", "/runners/app-co")).status).toBe(409);
    expect(s.containers.get("boss-man-runner-app-co")!.id).toBe("theirs");

    s.containers.clear();
    await s.call("PUT", "/runners/app-co", { token: TOKEN });
    expect((await s.call("POST", "/runners/app-co/restart")).status).toBe(200);
    expect(await (await s.call("DELETE", "/runners/app-co")).json()).toEqual({ slug: "app-co", removed: true });
    expect(existsSync(path.join(s.cfg.dataRoot, "companies/app-co/runner.token"))).toBe(false);
    expect(existsSync(path.join(s.cfg.dataRoot, "companies/app-co/workspaces"))).toBe(true);
    expect((await s.call("POST", "/runners/app-co/restart")).status).toBe(404);
  });

  it("BOS-3769: a name the guard's container already holds is refused in plain words too", async () => {
    const fake = fakeDocker();
    fake.containers.set("boss-man-netguard-app-co", { id: "theirguard", labels: {}, spec: { HostConfig: { NetworkMode: "container:theirs" }, Env: [] }, state: "running", imageId: "img1", startedAt: 1_000, health: "healthy", networks: new Set() });
    const err = (await launcher(config(), fake.docker).put("app-co", TOKEN).catch((e: Error) => e)) as Error;
    expect(err.message).toContain("already uses the name Boss Man needs for app-co's network guard");
    expect(err.message).toContain("Rename or remove it, then press Start again");
    expect(err.message).not.toContain("boss-man-netguard-app-co");
  });

  describe("BOS-3869: purge (a company being deleted)", () => {
    it("removes the runner, its guard, a left installer, the token and the whole folder; another company is untouched; a second call is a no-op", async () => {
      const s = await serve();
      await s.call("PUT", "/runners/app-co", { token: TOKEN });
      await s.call("PUT", "/runners/other-co", { token: TOKEN });
      const dir = path.join(s.cfg.dataRoot, "companies/app-co");
      writeFileSync(path.join(dir, "workspaces", "notes.txt"), "x".repeat(1000));
      mkdirSync(path.join(dir, "runner-data", "deep", "er"), { recursive: true });
      writeFileSync(path.join(dir, "runner-data", "deep", "er", "journal"), "y".repeat(500));
      // A one-shot installer left by a crash.
      s.containers.set("boss-man-claude-pack-app-co", { id: "pack1", labels: { "boss-man.claude-pack": "1", "boss-man.company": "app-co" }, spec: {}, state: "exited", imageId: "x", startedAt: 0, networks: new Set() });
      const removes = () => s.calls.filter((c) => c.startsWith("remove "));
      const before = removes().length;

      const res = await s.call("POST", "/runners/app-co/purge");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { slug: string; removed: boolean; guardRemoved: boolean; freedBytes: number };
      expect(body).toMatchObject({ slug: "app-co", removed: true, guardRemoved: true });
      expect(body.freedBytes).toBeGreaterThanOrEqual(1500);
      expect(removes().length - before).toBe(3);
      // Nothing of app-co is left: no container by name or label, no folder.
      expect([...s.containers.entries()].filter(([name, c]) => name.endsWith("app-co") || c.labels["boss-man.company"] === "app-co")).toEqual([]);
      expect(existsSync(dir)).toBe(false);
      // The other company keeps its runner, guard and folder.
      expect(s.containers.has("boss-man-runner-other-co")).toBe(true);
      expect(s.containers.has("boss-man-netguard-other-co")).toBe(true);
      expect(existsSync(path.join(s.cfg.dataRoot, "companies/other-co/runner.token"))).toBe(true);
      expect(await (await s.call("GET", "/wanted")).json()).toEqual(expect.not.arrayContaining(["app-co"]));

      const again = await s.call("POST", "/runners/app-co/purge");
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ slug: "app-co", removed: false, guardRemoved: false, freedBytes: 0 });
    });

    it("purges the folder of a company whose runner is already gone (stopped)", async () => {
      const s = await serve();
      await s.call("PUT", "/runners/app-co", { token: TOKEN });
      await s.call("DELETE", "/runners/app-co");
      const dir = path.join(s.cfg.dataRoot, "companies/app-co");
      expect(existsSync(path.join(dir, "workspaces"))).toBe(true);
      const res = await s.call("POST", "/runners/app-co/purge");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ removed: false });
      expect(existsSync(dir)).toBe(false);
    });

    it("refuses a bad slug, a body, the wrong method and a container it didn't make, and then keeps the folder", async () => {
      const s = await serve();
      expect((await s.call("POST", "/runners/..%2Fetc/purge")).status).toBe(400);
      expect((await s.call("POST", "/runners/App_Co/purge")).status).toBe(400);
      expect((await s.call("DELETE", "/runners/app-co/purge")).status).toBe(405);
      expect((await s.call("POST", "/runners/app-co/purge", { all: true })).status).toBe(400);
      expect((await s.call("POST", "/runners/app-co/purge", undefined, null)).status).toBe(401);
      mkdirSync(path.join(s.cfg.dataRoot, "companies/app-co/workspaces"), { recursive: true });
      s.containers.set("boss-man-runner-app-co", { id: "theirs", labels: {}, spec: {}, state: "running", imageId: "x", startedAt: 0, networks: new Set() });
      expect((await s.call("POST", "/runners/app-co/purge")).status).toBe(409);
      expect(s.containers.get("boss-man-runner-app-co")!.id).toBe("theirs");
      expect(existsSync(path.join(s.cfg.dataRoot, "companies/app-co/workspaces"))).toBe(true);
    });

    it("removes a folder holding a read-only directory (a package cache), and reports a purge as running then done", async () => {
      const s = await serve();
      await s.call("PUT", "/runners/app-co", { token: TOKEN });
      const dir = path.join(s.cfg.dataRoot, "companies/app-co");
      const ro = path.join(dir, "workspaces", "cache");
      mkdirSync(ro, { recursive: true });
      writeFileSync(path.join(ro, "mod.go"), "x".repeat(50));
      chmodSync(ro, 0o555);
      const res = await s.call("POST", "/runners/app-co/purge");
      expect(res.status).toBe(200);
      expect(existsSync(dir)).toBe(false);
      // The status endpoint reports the finished purge; a wrong method is still refused.
      const status = (await (await s.call("GET", "/runners/app-co/purge")).json()) as { state: string; freedBytes: number };
      expect(status.state).toBe("done");
      expect(status.freedBytes).toBeGreaterThanOrEqual(50);
      expect((await s.call("DELETE", "/runners/app-co/purge")).status).toBe(405);
    });

    it("a late allow-list push behind a purge does not recreate the folder; starting the slug again clears that and allows it", async () => {
      const s = await serve();
      await s.call("PUT", "/runners/app-co", { token: TOKEN });
      const dir = path.join(s.cfg.dataRoot, "companies/app-co");
      // In flight together, purge first: the allow push waits behind it and must not make netguard/ again.
      await Promise.all([s.call("POST", "/runners/app-co/purge"), s.call("PUT", "/runners/app-co/allow", { allow: ["example.com:443"] })]);
      expect(existsSync(dir)).toBe(false);
      // A put starts the runner again (a new company may get the same slug): its allow list is written again.
      await s.call("PUT", "/runners/app-co", { token: TOKEN });
      expect((await s.call("PUT", "/runners/app-co/allow", { allow: ["example.com:443"] })).status).toBe(200);
      expect(existsSync(path.join(dir, "netguard", "allow"))).toBe(true);
    });

    it("leaves another install's installer container alone", async () => {
      const s = await serve();
      s.containers.set("boss-man-claude-pack-app-co", { id: "pack2", labels: { "boss-man.claude-pack": "1", "boss-man.company": "app-co", "com.bossman.install": "elsewhere" }, spec: {}, state: "exited", imageId: "x", startedAt: 0, networks: new Set() });
      const s2 = launcher({ ...s.cfg, installLabel: "com.bossman.install=acme" }, s.docker);
      await s2.purge("app-co");
      expect(s.containers.has("boss-man-claude-pack-app-co")).toBe(true);
    });
  });

  it("BOS-3777: a failed Claude Code install is reported on the runner list, kept across a launcher restart, and cleared when an install works or the runner is removed", async () => {
    const s = await serve();
    const list = async () => (await (await s.call("GET", "/runners")).json()) as Array<{ packFault?: { reason: string; since: string } }>;
    // The runner still starts when the install fails (Claude absent, Codex and OpenCode keep working); the list says why.
    s.fail.pack = true;
    expect((await s.call("PUT", "/runners/app-co", { token: TOKEN })).status).toBe(200);
    const [bad] = await list();
    expect(bad!.packFault?.reason).toBe("the install stopped with an error");
    expect(Number.isNaN(Date.parse(bad!.packFault!.since))).toBe(false);
    // A launcher restart (a new launcher on the same data folder and containers) still reports it.
    const again = launcher(s.cfg, s.docker);
    expect((await again.list())[0]!.packFault?.reason).toBe("the install stopped with an error");
    // Restart doesn't run the installer, so it neither clears nor adds a fault.
    await s.call("POST", "/runners/app-co/restart");
    expect((await list())[0]!.packFault?.reason).toBe("the install stopped with an error");
    // A recreate whose install works clears the line.
    s.fail.pack = false;
    await s.call("POST", "/runners/app-co/recreate");
    expect((await list())[0]).not.toHaveProperty("packFault");
    expect((await list())[0]).toMatchObject({ packInstalled: true });
    expect(existsSync(path.join(s.cfg.dataRoot, "companies/app-co/claude-pack-fault.json"))).toBe(false);
    // A failed one again clears the installed mark and records the fault; Stop takes the note with the runner.
    s.fail.pack = true;
    await s.call("POST", "/runners/app-co/recreate");
    expect(existsSync(path.join(s.cfg.dataRoot, "companies/app-co/claude-pack-fault.json"))).toBe(true);
    expect((await list())[0]).not.toHaveProperty("packInstalled");
    await s.call("DELETE", "/runners/app-co");
    expect(existsSync(path.join(s.cfg.dataRoot, "companies/app-co/claude-pack-fault.json"))).toBe(false);
  });

  it("BOS-5077: on a compose install (only companies/ writable) a failure is shown, retried and then marked installed", async () => {
    const cfg = config();
    mkdirSync(path.join(cfg.dataRoot, "companies"));
    chmodSync(cfg.dataRoot, 0o500);
    try {
      const fake = fakeDocker();
      fake.fail.pack = true;
      const api = launcher(cfg, fake.docker);
      await api.put("app-co", TOKEN);
      const faultOf = () => readPackFault(path.join(cfg.dataRoot, "companies/app-co"));
      expect(faultOf()).toMatchObject({ reason: "the install stopped with an error", attempt: 1 });
      expect(readPackRetryState(cfg.dataRoot)).toMatchObject({ attempt: 1 });
      expect((await api.list())[0]).not.toHaveProperty("packInstalled");
      // A restarted launcher carries on from the saved state.
      const restarted = launcher(cfg, fake.docker);
      fake.fail.pack = false;
      expect(await restarted.retryPackInstalls(Date.parse(faultOf()!.nextTryAt!) + 1)).toBe(true);
      expect(faultOf()).toBeNull();
      expect(readPackRetryState(cfg.dataRoot)).toBeNull();
      expect((await restarted.list())[0]).toMatchObject({ packInstalled: true });
    } finally {
      chmodSync(cfg.dataRoot, 0o700);
    }
  });

  it("BOS-5077: when the retry state can't be saved, the failure reason is still saved", async () => {
    const cfg = config();
    mkdirSync(path.join(cfg.dataRoot, "companies/.claude-pack-retry.json"), { recursive: true });
    const fake = fakeDocker();
    fake.fail.pack = true;
    await launcher(cfg, fake.docker).put("app-co", TOKEN);
    expect(readPackFault(path.join(cfg.dataRoot, "companies/app-co"))).toMatchObject({ attempt: 1 });
  });

  it("BOS-5077: a failed Claude Code install is retried by itself with a gap, cleared on success, without recreating the runner", async () => {
    const cfg = config();
    const fake = fakeDocker();
    fake.fail.pack = true;
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    await api.put("homelab", TOKEN);
    const faultOf = (slug: string) => readPackFault(path.join(cfg.dataRoot, `companies/${slug}`));
    const runnerId = fake.containers.get("boss-man-runner-app-co")!.id;
    // The shared pack failed: every company's runner list says why, when it will be tried again, and that it is automatic.
    expect(faultOf("app-co")).toMatchObject({ reason: "the install stopped with an error", kind: "error", attempt: 1 });
    expect(faultOf("homelab")).toMatchObject({ attempt: 1 });
    const firstNext = Date.parse(faultOf("app-co")!.nextTryAt!);
    // Not due yet: no attempt. Once the gap has passed it runs by itself, and moves the count on.
    expect(await api.retryPackInstalls(firstNext - 1)).toBe(false);
    expect(await api.retryPackInstalls(firstNext + 1)).toBe(true);
    expect(faultOf("app-co")).toMatchObject({ attempt: 2, kind: "error" });
    expect(faultOf("homelab")).toMatchObject({ attempt: 2 });
    // Running the installer again never recreates or restarts the runner, so running work is not disturbed.
    expect(fake.containers.get("boss-man-runner-app-co")!.id).toBe(runnerId);
    expect(fake.calls.filter((c) => c === "create boss-man-runner-app-co")).toHaveLength(1);
    // A later retry works: both faults and the retry state clear, still without touching the runner.
    fake.fail.pack = false;
    const secondNext = Date.parse(faultOf("app-co")!.nextTryAt!);
    expect(await api.retryPackInstalls(secondNext + 1)).toBe(true);
    expect(faultOf("app-co")).toBeNull();
    expect(faultOf("homelab")).toBeNull();
    expect(readPackRetryState(cfg.dataRoot)).toBeNull();
    expect(fake.containers.get("boss-man-runner-app-co")!.id).toBe(runnerId);
  });

  it("BOS-5077: automatic retries stop at the limit, and Try again runs the installer now and restarts the count", async () => {
    const cfg = config();
    const fake = fakeDocker();
    fake.fail.pack = true;
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    const fault = () => readPackFault(path.join(cfg.dataRoot, "companies/app-co"));
    let now = Date.now();
    // After the first failure, each automatic retry runs at its due time until the limit is reached.
    for (let attempt = 2; attempt <= PACK_MAX_AUTO_RETRIES + 1; attempt++) {
      const due = Date.parse(fault()!.nextTryAt!);
      expect(due).toBeGreaterThan(now);
      now = due + 1;
      expect(await api.retryPackInstalls(now)).toBe(true);
      expect(fault()).toMatchObject({ attempt });
    }
    expect(fault()).toMatchObject({ attempt: PACK_MAX_AUTO_RETRIES + 1, gaveUp: true });
    expect(fault()!.nextTryAt).toBeUndefined();
    expect(await api.retryPackInstalls(now + 24 * 60 * 60_000)).toBe(false);
    // The button: the installer runs at once, without waiting for a gap; a failure starts the automatic retries again.
    expect(await api.retryPack("app-co")).toMatchObject({ ok: false, attempt: 1 });
    expect(fault()).toMatchObject({ attempt: 1 });
    expect(fault()!.nextTryAt).toBeDefined();
    fake.fail.pack = false;
    expect(await api.retryPack("app-co")).toEqual({ ok: true });
    expect(fault()).toBeNull();
    expect(readPackRetryState(cfg.dataRoot)).toBeNull();
  });

  it("BOS-5077: the runner list says an install is running while one is in flight (packInstalling)", async () => {
    const cfg = config();
    const fake = fakeDocker();
    fake.fail.pack = true;
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    // Hold the installer open during Try again, so a list read happens while it is in flight.
    let release: (() => void) | undefined;
    const held = new Promise<void>((r) => (release = r));
    fake.docker.wait = async () => {
      await held;
      return { stopped: true, exitCode: 0 };
    };
    const retry = api.retryPack("app-co");
    let seeing = false;
    for (let i = 0; i < 100 && !seeing; i++) {
      seeing = (await api.list())[0]?.packInstalling === true;
      if (!seeing) await new Promise((r) => setTimeout(r, 5));
    }
    expect(seeing).toBe(true);
    release!();
    expect(await retry).toEqual({ ok: true });
    expect((await api.list())[0]).not.toHaveProperty("packInstalling");
  });

  it("BOS-5077: a launcher restart resumes the retry from the saved state, and the HTTP retry route works for the server", async () => {
    const s = await serve();
    const list = async () => (await (await s.call("GET", "/runners")).json()) as Array<{ packFault?: { reason: string; attempt?: number; nextTryAt?: string; gaveUp?: boolean } }>;
    s.fail.pack = true;
    expect((await s.call("PUT", "/runners/app-co", { token: TOKEN })).status).toBe(200);
    expect((await list())[0]!.packFault).toMatchObject({ attempt: 1, reason: "the install stopped with an error" });
    // A new launcher on the same data folder reads the saved state and retries when due.
    const again = launcher(s.cfg, s.docker);
    const due = Date.parse((await list())[0]!.packFault!.nextTryAt!);
    s.fail.pack = false;
    expect(await again.retryPackInstalls(due + 1)).toBe(true);
    expect((await list())[0]).not.toHaveProperty("packFault");
    // Try again through the HTTP route: fails, reports the plain reason and keeps the fault; then succeeds and clears it.
    s.fail.pack = true;
    const bad = await s.call("POST", "/runners/app-co/pack/retry");
    expect(bad.status).toBe(200);
    expect(await bad.json()).toMatchObject({ ok: false, reason: "the install stopped with an error", attempt: 1 });
    expect((await list())[0]!.packFault).toMatchObject({ attempt: 1 });
    s.fail.pack = false;
    expect(await (await s.call("POST", "/runners/app-co/pack/retry")).json()).toEqual({ ok: true });
    expect((await list())[0]).not.toHaveProperty("packFault");
    // A retry for a company with no runner is refused.
    expect((await s.call("POST", "/runners/nope/pack/retry")).status).toBe(404);
  });

  it("BOS-5077: 'the installer couldn't start' (a missing image) counts as given up at once, without useless retries", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const create = fake.docker.create;
    fake.docker.create = async (name, spec) => {
      if (name.includes("claude-pack")) throw new Error("No such image: boss-man-runner:current");
      return create(name, spec);
    };
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    const fault = () => readPackFault(path.join(cfg.dataRoot, "companies/app-co"));
    expect(fault()).toMatchObject({ reason: "the installer couldn't start", kind: "installer", attempt: 1, gaveUp: true });
    expect(fault()!.nextTryAt).toBeUndefined();
    const now = Date.now();
    expect(await api.retryPackInstalls(now + 24 * 60 * 60_000)).toBe(false);
    // The button still tries there and then; with the image there it works and clears the fault.
    fake.docker.create = create;
    expect(await api.retryPack("app-co")).toEqual({ ok: true });
    expect(fault()).toBeNull();
  });

  it("BOS-5077: a retry installs from the image the running runner uses (the previous one after a rollback)", async () => {
    const cfg = config();
    const fake = fakeDocker();
    fake.fail.pack = true;
    const packImages: string[] = [];
    const create = fake.docker.create;
    fake.docker.create = async (name, spec) => {
      if (name.includes("claude-pack")) packImages.push((spec as { Image: string }).Image);
      return create(name, spec);
    };
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    await api.rollback("app-co");
    const fault = () => readPackFault(path.join(cfg.dataRoot, "companies/app-co"));
    expect(packImages).toEqual(["boss-man-runner:current", "boss-man-runner:previous"]);
    expect(fault()).toMatchObject({ attempt: 1 });
    // Try again and the automatic retry both install from the previous image the runner is on (its image ID, not the tag).
    fake.fail.pack = false;
    expect(await api.retryPack("app-co")).toEqual({ ok: true });
    expect(packImages.at(-1)).toBe("img0");
    fake.fail.pack = true;
    await api.retryPack("app-co");
    const due = Date.parse(fault()!.nextTryAt!);
    fake.fail.pack = false;
    expect(await api.retryPackInstalls(due + 1)).toBe(true);
    expect(packImages.at(-1)).toBe("img0");
  });

  it("BOS-5077 (infra review): a retry uses the running container's image ID, not a tag that has since moved", async () => {
    const cfg = config();
    const fake = fakeDocker();
    fake.fail.pack = true;
    const packImages: string[] = [];
    const create = fake.docker.create;
    fake.docker.create = async (name, spec) => {
      if (name.includes("claude-pack")) packImages.push((spec as { Image: string }).Image);
      return create(name, spec);
    };
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    expect(fake.containers.get("boss-man-runner-app-co")!.imageId).toBe("img1");
    fake.image.current = "img2"; // the current tag now points at a new build; the runner is still on img1
    fake.fail.pack = false;
    expect(await api.retryPack("app-co")).toEqual({ ok: true });
    expect(packImages.at(-1)).toBe("img1");
  });

  it("BOS-5077 (reviews): a held-open install doesn't hold a company lock; guard repair, restart, allow-list and Stop finish during it", async () => {
    for (const mode of ["automatic", "try-again"] as const) {
      const cfg = config();
      const fake = fakeDocker();
      fake.fail.pack = true;
      const api = launcher(cfg, fake.docker);
      await api.put("app-co", TOKEN);
      await api.put("homelab", TOKEN);
      const fault = readPackFault(path.join(cfg.dataRoot, "companies/app-co"))!;
      let release: (() => void) | undefined;
      const held = new Promise<void>((r) => (release = r));
      fake.docker.wait = async () => {
        await held;
        return { stopped: true, exitCode: 0 };
      };
      const pending = mode === "automatic" ? api.retryPackInstalls(Date.parse(fault.nextTryAt!) + 1) : api.retryPack("app-co");
      let installing = false;
      for (let i = 0; i < 100 && !installing; i++) {
        installing = (await api.list())[0]?.packInstalling === true;
        if (!installing) await new Promise((r) => setTimeout(r, 5));
      }
      expect(installing).toBe(true);
      expect(api.busy().busy).toBe(true);
      // Both runners restart by themselves while the installer is still held open.
      await fake.docker.restart(fake.containers.get("boss-man-runner-app-co")!.id);
      await fake.docker.restart(fake.containers.get("boss-man-runner-homelab")!.id);
      const deadline = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for work that should not need the install lock (${mode})`)), 2_000))]);
      expect((await deadline(api.reconcileGuards())).sort()).toEqual(["app-co", "homelab"]);
      await deadline(api.restart("app-co"));
      expect((await deadline(api.setAllow("app-co", ["example.com:443"]))).allow).toEqual(["example.com:443"]);
      await deadline(api.remove("homelab"));
      expect(fake.containers.has("boss-man-runner-homelab")).toBe(false);
      release!();
      expect(await pending).toEqual(mode === "automatic" ? true : { ok: true });
      expect(api.busy().busy).toBe(false);
    }
  });

  it("BOS-3777: a fault file that is unreadable or isn't ours is no line", async () => {
    const s = await serve();
    await s.call("PUT", "/runners/app-co", { token: TOKEN });
    writeFileSync(path.join(s.cfg.dataRoot, "companies/app-co/claude-pack-fault.json"), "not json");
    expect((await (await s.call("GET", "/runners")).json())[0]).not.toHaveProperty("packFault");
    writeFileSync(path.join(s.cfg.dataRoot, "companies/app-co/claude-pack-fault.json"), JSON.stringify({ reason: 5, since: "x" }));
    expect((await (await s.call("GET", "/runners")).json())[0]).not.toHaveProperty("packFault");
  });

  it("recreates every runner it made, for an image update", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    await api.put("homelab", TOKEN);
    fake.containers.set("someone-else", { id: "x", labels: { "boss-man.launcher": "1", "boss-man.company": "app-co" }, spec: {}, state: "running", imageId: "x", startedAt: 0, networks: new Set() });
    // A folder added to MOUNTS after the runner was first made (e.g. opencode) is created on recreate, not left to Docker.
    rmSync(path.join(cfg.dataRoot, "companies/app-co/opencode"), { recursive: true });
    expect(await api.recreateAll()).toEqual(["app-co", "homelab"]);
    expect(existsSync(path.join(cfg.dataRoot, "companies/app-co/opencode"))).toBe(true);
    expect(fake.containers.get("someone-else")!.id).toBe("x");
  });

  it("builds the network guard: it joins the runner's namespace with NET_ADMIN and nothing else", () => {
    const cfgFixed = config();
    expect(netguardSpec(cfgFixed, "app-co", "abc123")).toEqual({
      Image: "boss-man-netguard:current",
      Env: ["NETGUARD_ALLOW=server:3100"],
      Healthcheck: { Test: ["CMD", "nft", "list", "table", "inet", "bossman_netguard"], Interval: 1_000_000_000, Timeout: 3_000_000_000, Retries: 3 },
      Labels: { "boss-man.netguard": "1", "boss-man.company": "app-co" },
      HostConfig: {
        Binds: [`${path.join(cfgFixed.dataRoot, "companies/app-co/netguard")}:/etc/netguard:ro`],
        NetworkMode: "container:abc123",
        CapDrop: ["ALL"],
        CapAdd: ["NET_ADMIN"],
        SecurityOpt: ["no-new-privileges:true"],
        Privileged: false,
        Devices: [],
        PidMode: "",
        IpcMode: "private",
        ReadonlyRootfs: true,
        PidsLimit: 32,
        Memory: 67108864,
        RestartPolicy: { Name: "no" },
        LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
      },
    });
    expect(netguardSpec({ ...cfgFixed, guardAllow: ["crawl:8000", "192.168.1.5:9"] }, "app-co", "abc").Env).toEqual(["NETGUARD_ALLOW=server:3100", "NETGUARD_EXTRA=crawl:8000 192.168.1.5:9"]);
    expect(() => netguardSpec(config(), "app-co", "x;rm")).toThrow();
    expect(() => netguardSpec(config(), "../etc", "abc")).toThrow();
    expect(serverAddress("ws://server:3100/api/runner/connect")).toBe("server:3100");
    expect(serverAddress("wss://boss.example.com/api/runner/connect")).toBe("boss.example.com:443");
    expect(serverAddress("ws://10.0.0.5/x")).toBe("10.0.0.5:80");
    // The runner keeps no capability.
    expect(containerSpec(config(), "app-co").HostConfig.CapAdd).toEqual([]);
  });

  it("BOS-1152: Checks at once is taken even when the data folder cannot be written (the launcher's root is read-only)", async () => {
    const api = launcher({ ...config(), dataRoot: path.join(tmpdir(), "bm-no-such-folder-1152", "nested") }, fakeDocker().docker);
    expect(await api.setChecks(3)).toMatchObject({ requested: 3, slots: 3 });
    expect(api.plannedChecks()).toMatchObject({ requested: 3, slots: 3 });
  });

  describe("BOS-1498: sizing from Agents at once", () => {
    const GIB = 1024 ** 3;
    it("a fresh install (no runners yet) follows the formula and keeps nothing", async () => {
      const cfg = { ...config(), requestedSlots: 1 };
      const api = launcher(cfg, fakeDocker().docker);
      // 2 GB + 1 GB per agent + 5 GB per check (BOS-4106: a check was planned at 3 GB).
      expect(await api.setChecks(1, 2)).toMatchObject({ agents: 2, memoryBytes: 9 * GIB, why: "9 GB: 2 agents at once and 1 check." });
      expect(cfg.kept).toBeUndefined();
      expect(JSON.parse(readFileSync(path.join(cfg.dataRoot, "launcher-checks.json"), "utf8"))).toEqual({ slots: 1, agents: 2 });
      await api.put("app-co", TOKEN);
      // BOS-4032: each runner row also carries its planned size from the shared memory budget.
      expect((await api.checks()).runners).toEqual([{ slug: "app-co", slots: 1, memoryBytes: 9 * GIB, plannedBytes: 9 * GIB, plannedSlots: 1, why: "9 GB: 2 agents at once and 1 check." }]);
    });

    it("an upgraded install keeps its runners' memory until a setting is lowered, so nothing is recreated", async () => {
      const cfg = { ...config(), requestedSlots: 1 };
      const fake = fakeDocker();
      const api = launcher(cfg, fake.docker);
      await api.put("app-co", TOKEN); // made on the old base: 16 GB (BOS-4106: 11 GB + one 5 GB check, the same 16 GB)
      expect((await api.checks()).runners[0]!.memoryBytes).toBe(16 * GIB);
      const first = await api.setChecks(1, 6);
      expect(first).toMatchObject({ memoryBytes: 16 * GIB });
      expect(first.why).toMatch(/^16 GB: kept from before \(6 agents at once and 1 check need 13 GB\)/);
      expect(cfg.kept).toEqual({ bytes: 16 * GIB, slots: 1, agents: 6 });
      const c = await api.checks();
      expect(c.runners.every((r) => r.memoryBytes === c.memoryBytes && r.slots === c.slots)).toBe(true);
      // Saved, so a launcher restart (main.ts reads the file) keeps it too.
      expect(JSON.parse(readFileSync(path.join(cfg.dataRoot, "launcher-checks.json"), "utf8"))).toEqual({ slots: 1, agents: 6, kept: { bytes: 16 * GIB, slots: 1, agents: 6 } });
      // Raising never goes below what was kept, and adds once the formula passes it.
      expect(await api.setChecks(1, 7)).toMatchObject({ memoryBytes: 16 * GIB }); // 2 + 7 + 5 = 14
      expect(await api.setChecks(2, 6)).toMatchObject({ memoryBytes: 18 * GIB, why: "18 GB: 6 agents at once and 2 checks." });
      expect(await api.setChecks(1, 6)).toMatchObject({ memoryBytes: 16 * GIB });
      // A later push is not a "first" one: nothing is re-recorded.
      expect(cfg.kept).toEqual({ bytes: 16 * GIB, slots: 1, agents: 6 });
      // Lowering one setting moves to the formula, also when raised back.
      expect(await api.setChecks(1, 4)).toMatchObject({ memoryBytes: 11 * GIB, why: "11 GB: 4 agents at once and 1 check." });
      expect(cfg.kept).toBeUndefined();
      expect(await api.setChecks(1, 6)).toMatchObject({ memoryBytes: 13 * GIB });
    });

    it("PUT /checks takes { slots } (an older server) or { slots, agents }, and nothing else", async () => {
      const s = await serve();
      expect(await (await s.call("PUT", "/checks", { slots: 2 })).json()).toMatchObject({ requested: 2, agents: null });
      expect(await (await s.call("PUT", "/checks", { slots: 1, agents: 3 })).json()).toMatchObject({ requested: 1, agents: 3, memoryBytes: 10 * GIB });
      // An older server sending { slots } again leaves the agents number alone.
      expect(await (await s.call("PUT", "/checks", { slots: 1 })).json()).toMatchObject({ agents: 3 });
      for (const bad of [{ agents: 3 }, { slots: 1, agents: "3" }, { slots: 1, agents: -1 }, { slots: 1, agents: 2.5 }, { slots: 1, agents: 1, extra: 1 }]) expect((await s.call("PUT", "/checks", bad)).status, JSON.stringify(bad)).toBe(400);
      expect(await (await s.call("GET", "/checks")).json()).toMatchObject({ requested: 1, agents: 3, why: expect.stringMatching(/^10 GB: 3 agents at once and 1 check/) });
    });

    it("BOS-4032 (reviews): its own guards and Claude pack installers aren't other containers; a failed listing keeps the last list", async () => {
      const cfg: LauncherConfig = { ...config(), requestedSlots: 1, requestedAgents: 2, hostMemoryBytes: 40 * GIB };
      const fake = fakeDocker();
      const summary = (Id: string, name: string, Labels: Record<string, string>) => ({ Id, Names: [`/${name}`], Image: "x", State: "running", Status: "Up", Labels, Created: 0 }) as ContainerSummary;
      let listFails = false;
      const docker: Docker = {
        ...fake.docker,
        async listRunning() {
          if (listFails) throw new DockerError(500, "Listing containers failed");
          return [
            ...[...fake.containers.entries()].map(([name, c]) => summary(c.id, name, c.labels)),
            summary("pack-1", "boss-man-claude-pack-app-co", { "boss-man.claude-pack": "1", "boss-man.company": "app-co" }),
            summary("tool-1", "some-tool", {}),
            // BOS-4106: another stack's runner (staging), counted idle, not at its 4 GB limit.
            summary("stage-1", "boss-man-staging-runner-stage-co", { "boss-man.launcher": "1", "boss-man.company": "stage-co", "boss-man.stack": "boss-man-staging" }),
          ];
        },
        async inspect(name: string) {
          if (name === "stage-1") return { Id: "stage-1", Name: "/boss-man-staging-runner-stage-co", Config: { Labels: {} }, HostConfig: { Memory: 4 * GIB }, State: { Status: "running" } } as ContainerInfo;
          if (name === "tool-1") return { Id: "tool-1", Name: "/some-tool", Config: { Labels: {} }, HostConfig: { Memory: 6 * GIB }, State: { Status: "running" } } as ContainerInfo;
          if (name === "pack-1") return { Id: "pack-1", Name: "/boss-man-claude-pack-app-co", Config: { Labels: {} }, HostConfig: { Memory: 2 * GIB }, State: { Status: "running" } } as ContainerInfo;
          return fake.docker.inspect(name);
        },
      };
      const api = launcher(cfg, docker);
      await api.put("app-co", TOKEN);
      expect(fake.containers.has("boss-man-netguard-app-co")).toBe(true);
      const { budget } = await api.checks();
      // Only the other app and the other stack's runner count; this launcher's guard is counted once per runner (64 MB), the pack
      // installer not at all. The staging runner is marked, so it is counted at 1 GB idle (BOS-4106): 40 − 6 − 6 − 1 − 64 MB.
      expect(budget).toMatchObject({
        others: [{ name: "some-tool", memoryBytes: 6 * GIB }, { name: "boss-man-staging-runner-stage-co", memoryBytes: 4 * GIB, runner: true }],
        otherLimitedBytes: 10 * GIB,
        budgetBytes: 27 * GIB - 64 * 1024 ** 2,
        guardBytes: 64 * 1024 ** 2,
        over: false,
      });
      // Docker times out (likely when memory is short): the last list stands, so the tool's limit is still counted.
      listFails = true;
      expect((await api.checks()).budget).toMatchObject({ otherLimitedBytes: 10 * GIB });
    });

    it("BOS-5070: reports whether Docker can apply memory limits", async () => {
    const fake = fakeDocker();
    const api = launcher(config(), { ...fake.docker, hostInfo: async () => ({ dockerVersion: "27.0.1", osType: "linux", memoryLimit: false }) });
    expect((await api.checks()).memoryLimitSupported).toBe(false);
    const unknown = launcher(config(), fake.docker);
    expect((await unknown.checks()).memoryLimitSupported).toBeNull();
  });

  it("BOS-4032: PUT /checks also takes each company's need, checked entry by entry, and keeps it", async () => {
      const s = await serve();
      const companies = { "big-co": { agents: 8, checks: true }, "small-co": { agents: 2, checks: false } };
      expect((await s.call("PUT", "/checks", { slots: 1, agents: 8, companies })).status).toBe(200);
      expect(await (await s.call("GET", "/checks")).json()).toMatchObject({ companies });
      for (const bad of [
        { slots: 1, agents: 8, companies: [] },
        { slots: 1, agents: 8, companies: { "Bad Slug": { agents: 1, checks: true } } },
        { slots: 1, agents: 8, companies: { a: { agents: 1 } } },
        { slots: 1, agents: 8, companies: { a: { agents: 99, checks: true } } },
      ])
        expect((await s.call("PUT", "/checks", bad)).status, JSON.stringify(bad)).toBe(400);
      // A refused list leaves the last good one in place.
      expect(await (await s.call("GET", "/checks")).json()).toMatchObject({ companies });
      // A field a later server adds is ignored, not refused, so the push still lands (adversarial review).
      const later = { "big-co": { agents: 8, checks: true, more: 1 }, "small-co": { agents: 2, checks: false } };
      expect((await s.call("PUT", "/checks", { slots: 1, agents: 8, companies: later })).status).toBe(200);
      expect((await (await s.call("GET", "/checks")).json()).companies).toEqual(companies);
    });
  });

  it("BOS-2904: two installs on one host with a same-named company get their own names and never list or touch each other's runner", async () => {
    const fake = fakeDocker();
    const mk = (project: string) => {
      const installLabel = `com.bossman.install=${project}`;
      return { ...config(), installLabel, stack: stackFromInstall(installLabel) };
    };
    const a = launcher(mk("boss-man"), fake.docker);
    const b = launcher(mk("other_two"), fake.docker);
    await a.put("app-co", TOKEN);
    await b.put("app-co", TOKEN);
    const s2 = stackFromInstall("com.bossman.install=other_two")!;
    expect([...fake.containers.keys()].sort()).toEqual(["boss-man-netguard-app-co", `boss-man-${s2}-netguard-app-co`, `boss-man-${s2}-runner-app-co`, "boss-man-runner-app-co"].sort());
    expect(fake.containers.get(`boss-man-${s2}-runner-app-co`)?.labels["com.bossman.install"]).toBe("other_two");
    expect((await a.list()).map((r) => r.slug)).toEqual(["app-co"]);
    expect((await b.list()).map((r) => r.slug)).toEqual(["app-co"]);
    await b.remove("app-co");
    expect([...fake.containers.keys()].sort()).toEqual(["boss-man-netguard-app-co", "boss-man-runner-app-co"]);
    expect((await a.list()).map((r) => r.slug)).toEqual(["app-co"]);
    // A same-named container stamped by another install is refused, not stopped or replaced.
    const c = launcher({ ...mk("boss-man"), installLabel: "com.bossman.install=intruder" }, fake.docker);
    await expect(c.put("app-co", TOKEN)).rejects.toThrow(/already uses the name/);
    expect(await c.list()).toEqual([]);
    expect(stackFromInstall(undefined)).toBeUndefined();
    expect(stackFromInstall("com.bossman.install=boss-man")).toBeUndefined();
  });

  it("BOS-2904: stackFromInstall always gives a name parseStack accepts, and different projects give different names", () => {
    const of = (p: string) => stackFromInstall(`com.bossman.install=${p}`);
    expect(of("acme")).toBe("acme");
    expect(of("")).toBeUndefined();
    for (const p of ["runner", "netguard", "a_b", "a-b", "x".repeat(60), "Other_Two", "---", "my-very-long-project-name-here"]) {
      const s = of(p);
      expect(s, p).toBeDefined();
      expect(parseStack(s), p).toBe(s);
    }
    expect(of("a_b")).not.toBe(of("a-b"));
    expect(of("runner")).not.toBe("runner");
    expect(of("netguard")).not.toBe("netguard");
  });

  describe("BOS-2904: runners from before the change (old names, no stack label)", () => {
    const label = "com.bossman.install=acme";
    const mkCfg = (installLabel = label) => ({ ...config(), installLabel, stack: stackFromInstall(installLabel) });
    const legacy = (fake: ReturnType<typeof fakeDocker>, extra: Record<string, string> = { "com.bossman.install": "acme" }) => {
      fake.containers.set("boss-man-runner-app-co", { id: "old-r", labels: { "boss-man.launcher": "1", "boss-man.company": "app-co", ...extra }, spec: {}, state: "running", imageId: "x", startedAt: 0, networks: new Set() });
      fake.containers.set("boss-man-netguard-app-co", { id: "old-g", labels: { "boss-man.netguard": "1", "boss-man.company": "app-co", ...extra }, spec: {}, state: "running", imageId: "x", startedAt: 0, networks: new Set() });
    };
    const seedToken = (cfg: LauncherConfig) => {
      mkdirSync(path.join(cfg.dataRoot, "companies", "app-co"), { recursive: true });
      writeFileSync(path.join(cfg.dataRoot, "companies", "app-co", "runner.token"), TOKEN);
    };

    it("the heal timer replaces the old runner and guard with one new-named runner", async () => {
      const cfg = mkCfg();
      const fake = fakeDocker();
      legacy(fake);
      seedToken(cfg);
      const api = launcher(cfg, fake.docker);
      expect(await api.list()).toEqual([]);
      expect(await api.healMissing(1_000)).toEqual(["app-co"]);
      const s = cfg.stack!;
      expect([...fake.containers.keys()].sort()).toEqual([`boss-man-${s}-netguard-app-co`, `boss-man-${s}-runner-app-co`].sort());
      expect((await api.list()).map((r) => r.slug)).toEqual(["app-co"]);
    });

    it("Stop removes an old-named runner and guard too", async () => {
      const cfg = mkCfg();
      const fake = fakeDocker();
      legacy(fake);
      await launcher(cfg, fake.docker).remove("app-co");
      expect(fake.containers.size).toBe(0);
    });

    it("an old-named container with another install's label, or none, is left alone", async () => {
      for (const extra of [{ "com.bossman.install": "other" }, {}] as Record<string, string>[]) {
        const cfg = mkCfg();
        const fake = fakeDocker();
        legacy(fake, extra);
        seedToken(cfg);
        const api = launcher(cfg, fake.docker);
        await api.healMissing(1_000);
        expect(fake.containers.has("boss-man-runner-app-co")).toBe(true);
        expect(fake.containers.has("boss-man-netguard-app-co")).toBe(true);
        await api.remove("app-co");
        expect(fake.containers.has("boss-man-runner-app-co")).toBe(true);
      }
    });

    it("BOS-3015: a label-less old runner is replaced when it mounts this install's company folder, left alone when it mounts another's", async () => {
      for (const [root, replaced] of [["own", true], ["elsewhere", false]] as const) {
        const cfg = mkCfg();
        const fake = fakeDocker();
        legacy(fake, {});
        const dir = root === "own" ? path.join(cfg.dataRoot, "companies", "app-co") : "/srv/other-install/companies/app-co";
        for (const n of ["boss-man-runner-app-co", "boss-man-netguard-app-co"]) fake.containers.get(n)!.spec = { HostConfig: { Binds: [`${path.join(dir, "netguard")}:/etc/netguard:ro`] } };
        seedToken(cfg);
        await launcher(cfg, fake.docker).healMissing(1_000);
        expect(fake.containers.has("boss-man-runner-app-co")).toBe(!replaced);
        expect(fake.containers.has(`boss-man-${cfg.stack}-runner-app-co`)).toBe(true);
      }
    });

    it("the default project searches for nothing legacy", async () => {
      const cfg = mkCfg("com.bossman.install=boss-man");
      expect(cfg.stack).toBeUndefined();
      const fake = fakeDocker();
      const api = launcher(cfg, fake.docker);
      await api.put("app-co", TOKEN);
      expect(fake.containers.has("boss-man-runner-app-co")).toBe(true);
    });
  });

  it("BOS-69: a named stack uses its own names, images and labels, and never lists or touches the other stack's runners", async () => {
    const fake = fakeDocker();
    const prod = launcher(config(), fake.docker);
    const staging = launcher({ ...config(), stack: "staging" }, fake.docker);
    await prod.put("app-co", TOKEN);
    await staging.put("app-co", TOKEN);
    expect([...fake.containers.keys()].sort()).toEqual(["boss-man-netguard-app-co", "boss-man-runner-app-co", "boss-man-staging-netguard-app-co", "boss-man-staging-runner-app-co"]);
    const spec = containerSpec({ ...config(), stack: "staging" }, "app-co");
    expect(spec.Image).toBe("boss-man-staging-runner:current");
    expect(spec.Labels).toEqual({ "boss-man.launcher": "1", "boss-man.company": "app-co", "boss-man.stack": "staging" });
    expect(netguardSpec({ ...config(), stack: "staging" }, "app-co", "abc").Image).toBe("boss-man-staging-netguard:current");
    // Each sees only its own, and removing staging's runner leaves production's.
    expect((await prod.list()).map((r) => r.slug)).toEqual(["app-co"]);
    expect(await staging.list()).toHaveLength(1);
    await staging.remove("app-co");
    expect([...fake.containers.keys()].sort()).toEqual(["boss-man-netguard-app-co", "boss-man-runner-app-co"]);
    // The default stack's output is unchanged.
    expect(containerSpec(config(), "app-co").Image).toBe("boss-man-runner:current");
    expect(containerSpec(config(), "app-co").Labels).toEqual({ "boss-man.launcher": "1", "boss-man.company": "app-co" });
    expect([parseStack(undefined), parseStack(" "), parseStack("staging")]).toEqual([undefined, undefined, "staging"]);
    for (const bad of ["Staging", "a-b", "runner", "netguard", "x".repeat(17)]) expect(() => parseStack(bad)).toThrow();
  });

  it("removes the runner if its guard can't start, so no runner is left unguarded", async () => {
    const cfg = config();
    const fake = fakeDocker();
    fake.fail.guard = true;
    await expect(launcher(cfg, fake.docker).put("app-co", TOKEN)).rejects.toThrow("no such image");
    expect(fake.containers.size).toBe(0);
  });

  it("lists as wanted a runner that runs or has a token left, and not one the owner stopped", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const api = launcher(cfg, fake.docker);
    expect(await api.wanted()).toEqual([]);
    await api.put("app-co", TOKEN);
    expect(await api.wanted()).toEqual(["app-co"]);
    // Its container is gone but the token stays (guard failure): still wanted, the self-heal will make it again.
    fake.containers.clear();
    expect(await api.wanted()).toEqual(["app-co"]);
    await api.remove("app-co");
    expect(await api.wanted()).toEqual([]);
  });

  it("makes a runner again after its guard failed, waiting longer after each failure, and not after an owner Stop", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const api = launcher(cfg, fake.docker);
    fake.fail.guard = true;
    await expect(api.put("app-co", TOKEN)).rejects.toThrow("no such image");
    expect(fake.containers.size).toBe(0);
    // Still failing: tried now, then not again until the wait is over (10 s, then 20 s).
    await expect(api.healMissing(1_000)).rejects.toThrow("app-co");
    expect(await api.healMissing(5_000)).toEqual([]);
    await expect(api.healMissing(12_000)).rejects.toThrow("app-co");
    expect(await api.healMissing(20_000)).toEqual([]);
    // The cause is gone: the next try after the wait brings it back.
    fake.fail.guard = false;
    expect(await api.healMissing(40_000)).toEqual(["app-co"]);
    expect(fake.containers.has("boss-man-runner-app-co")).toBe(true);
    expect(fake.containers.has("boss-man-netguard-app-co")).toBe(true);
    // Nothing missing now.
    expect(await api.healMissing(50_000)).toEqual([]);
    // An owner Stop removes the token, so it stays stopped.
    await api.remove("app-co");
    expect(await api.healMissing(60_000)).toEqual([]);
    expect(fake.containers.size).toBe(0);
  });

  it("does not keep trying when the host can't load the guard rules (enforce mode)", async () => {
    const cfg = { ...config(), guardMode: "enforce" as const };
    const fake = fakeDocker();
    const api = launcher(cfg, fake.docker);
    fake.fail.nft = true;
    await expect(api.put("app-co", TOKEN)).rejects.toThrow();
    fake.fail.nft = false;
    expect(await api.healMissing(1_000_000)).toEqual([]);
    expect(fake.containers.has("boss-man-runner-app-co")).toBe(false);
  });

  it("restarts the guard after the runner restarts, and removes it with the runner", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    const first = fake.containers.get("boss-man-netguard-app-co")!.id;
    await api.restart("app-co");
    expect(fake.containers.get("boss-man-netguard-app-co")!.id).not.toBe(first);
    expect((fake.containers.get("boss-man-netguard-app-co")!.spec as { HostConfig: { NetworkMode: string } }).HostConfig.NetworkMode).toBe(`container:${fake.containers.get("boss-man-runner-app-co")!.id}`);
    await api.remove("app-co");
    expect(fake.containers.size).toBe(0);
  });

  it("starts a guard again when its runner restarted by itself, and leaves a current guard alone", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    expect(await api.reconcileGuards()).toEqual([]);
    // Docker restarted the runner after a crash: its namespace is new.
    await fake.docker.restart(fake.containers.get("boss-man-runner-app-co")!.id);
    expect(await api.reconcileGuards()).toEqual(["app-co"]);
    expect(await api.reconcileGuards()).toEqual([]);
    // The guard is gone altogether.
    fake.containers.delete("boss-man-netguard-app-co");
    expect(await api.reconcileGuards()).toEqual(["app-co"]);
    expect(fake.containers.has("boss-man-netguard-app-co")).toBe(true);
  });

  it("reports the guard's real state: a dead, missing or older guard is 'down', also after a launcher restart (BOS-436)", async () => {
    const fake = fakeDocker();
    await launcher(config(), fake.docker).put("app-co", TOKEN);
    const guardOf = () => fake.containers.get("boss-man-netguard-app-co")!;
    // A new launcher process has no memory of the first one's work.
    const api = launcher(config(), fake.docker);
    expect((await api.list())[0]!.guard).toBe("on");
    guardOf().state = "exited"; // the guard died after start
    expect((await api.list())[0]!.guard).toBe("down");
    guardOf().state = "running";
    guardOf().health = "unhealthy";
    expect((await api.list())[0]!.guard).toBe("down");
    guardOf().health = "healthy";
    fake.containers.delete("boss-man-netguard-app-co"); // e.g. the host rebooted and it never came back
    expect((await api.list())[0]!.guard).toBe("down");
    // The runner comes back by itself (unless-stopped) and the guard hasn't: reconcile repairs it.
    expect(await api.reconcileGuards()).toEqual(["app-co"]);
    expect((await api.list())[0]!.guard).toBe("on");
    // Runner restarted after the guard started: the guard is in an old namespace.
    await fake.docker.restart(fake.containers.get("boss-man-runner-app-co")!.id);
    expect((await api.list())[0]!.guard).toBe("down");
    expect(await api.reconcileGuards()).toEqual(["app-co"]);
    expect((await api.list())[0]!.guard).toBe("on");
  });

  it("a host that can't load nftables stays 'unavailable' after a launcher restart; enforce mode says 'down'", async () => {
    const fake = fakeDocker();
    fake.fail.nft = true;
    await launcher(config(), fake.docker).put("app-co", TOKEN);
    expect((await launcher(config(), fake.docker).list())[0]!.guard).toBe("unavailable");
    expect((await launcher({ ...config(), guardMode: "enforce" }, fake.docker).list())[0]!.guard).toBe("down");
  });

  it("recreates one company's runner and says which runners are on the current image", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    await api.put("homelab", TOKEN);
    fake.image.current = "img2"; // update-runner.sh tagged a new build
    expect((await api.list()).map((r) => [r.slug, r.current])).toEqual([["app-co", false], ["homelab", false]]);
    fake.calls.length = 0;
    expect(await api.recreate("app-co")).toMatchObject({ slug: "app-co" });
    expect(fake.calls.filter((c) => c.startsWith("create"))).toEqual(["create boss-man-claude-pack-app-co", "create boss-man-runner-app-co", "create boss-man-netguard-app-co"]);
    expect((await api.list()).map((r) => [r.slug, r.current])).toEqual([["homelab", false], ["app-co", true]]);
    await expect(api.recreate("nobody")).rejects.toMatchObject({ status: 404 });
  });

  // BOS-382: a drain's swap that keeps failing is tried again, then goes back to the image the runner ran before.
  it("tries a recreate again after a failed one left no container, and can go back to the previous image", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    // A failed swap: the old runner was removed first and the new one never made it.
    fake.containers.delete("boss-man-runner-app-co");
    expect(await api.recreate("app-co")).toMatchObject({ slug: "app-co" });
    fake.containers.delete("boss-man-runner-app-co");
    fake.calls.length = 0;
    expect(await api.rollback("app-co")).toMatchObject({ slug: "app-co", image: "boss-man-runner:previous" });
    expect(fake.calls.filter((c) => c.startsWith("create"))).toEqual(["create boss-man-claude-pack-app-co", "create boss-man-runner-app-co", "create boss-man-netguard-app-co"]);
    expect((fake.containers.get("boss-man-runner-app-co")!.spec as { Image: string }).Image).toBe("boss-man-runner:previous");
    fake.fail.noPrevious = true;
    await expect(api.rollback("app-co")).rejects.toMatchObject({ status: 409 });
    // A company the owner stopped (token removed) is still refused: a retry never brings back a stopped runner.
    await api.remove("app-co");
    await expect(api.recreate("app-co")).rejects.toMatchObject({ status: 404 });
    await expect(api.rollback("app-co")).rejects.toMatchObject({ status: 404 });
  });

  it("exposes going back over HTTP: POST /runners/<slug>/previous, no body", async () => {
    const s = await serve();
    await s.call("PUT", "/runners/app-co", { token: TOKEN });
    expect((await s.call("GET", "/runners/app-co/previous")).status).toBe(405);
    expect((await s.call("POST", "/runners/app-co/previous", { image: "alpine" })).status).toBe(400);
    expect((await s.call("POST", "/runners/nobody/previous")).status).toBe(404);
    expect((await s.call("POST", "/runners/app-co/previous")).status).toBe(200);
    expect((await s.call("POST", "/runners/app-co/previous", undefined, null)).status).toBe(401);
  });

  it("exposes recreate over HTTP: POST only, no body, only its own containers", async () => {
    const s = await serve();
    await s.call("PUT", "/runners/app-co", { token: TOKEN });
    expect((await s.call("GET", "/runners/app-co/recreate")).status).toBe(405);
    expect((await s.call("POST", "/runners/app-co/recreate", { image: "alpine" })).status).toBe(400);
    expect((await s.call("POST", "/runners/nobody/recreate")).status).toBe(404);
    s.calls.length = 0;
    expect((await s.call("POST", "/runners/app-co/recreate")).status).toBe(200);
    expect(s.calls).toContain("create boss-man-runner-app-co");
    expect((await s.call("POST", "/runners/app-co/recreate", undefined, null)).status).toBe(401);
  });
  it("waits for the guard's rules, and takes the runner down in enforce and auto mode when the guard stops for another reason", async () => {
    const fake = fakeDocker();
    fake.fail.hang = true;
    const err = (await launcher(config(), fake.docker).put("app-co", TOKEN).catch((e: Error) => e)) as Error;
    expect(err.message).toContain("took too long to start, so its runner stays paused. Boss Man tries again by itself");
    expect(err.message).not.toContain("rules in time");
    expect(fake.containers.has("boss-man-runner-app-co")).toBe(false);
  });

  it("a ruleset the guard refuses (exit 4) is not 'unavailable': even in auto mode the runner is removed", async () => {
    const fake = fakeDocker();
    fake.fail.bad = true;
    const err = (await launcher(config(), fake.docker).put("app-co", TOKEN).catch((e: Error) => e)) as Error & { status?: number };
    expect(err.status).toBe(502);
    // BOS-3769: no exit code, no Docker command and no log advice in what the owner reads.
    expect(err.message).toContain("The network guard for app-co stopped, so its runner is paused with its work kept");
    expect(err.message).toContain("Boss Man keeps trying");
    expect(err.message).not.toContain("exit code");
    expect(err.message).not.toContain("docker logs");
    expect(fake.containers.has("boss-man-runner-app-co")).toBe(false);
  });

  it("DR-007: a guard failing after a restart or in reconcile freezes the runner, never removes it", async () => {
    const fake = fakeDocker();
    const api = launcher(config(), fake.docker);
    await api.put("app-co", TOKEN);
    fake.fail.guard = true;
    await expect(api.restart("app-co")).rejects.toThrow();
    expect(fake.containers.get("boss-man-runner-app-co")?.state).toBe("paused");
    expect(fake.calls.some((c) => c.startsWith("remove") && c.includes(fake.containers.get("boss-man-runner-app-co")!.id))).toBe(false);

    fake.fail.guard = false;
    await api.put("app-co", TOKEN);
    await fake.docker.restart(fake.containers.get("boss-man-runner-app-co")!.id);
    fake.fail.guard = true;
    await expect(api.reconcileGuards()).rejects.toThrow();
    expect(fake.containers.get("boss-man-runner-app-co")?.state).toBe("paused");
  });

  it("DR-007 row 1: guard gone but the runner didn't restart: the guard is retried, the runner keeps working", async () => {
    const fake = fakeDocker();
    const api = launcher(config(), fake.docker);
    await api.put("app-co", TOKEN);
    const runner = fake.containers.get("boss-man-runner-app-co")!;
    fake.containers.delete("boss-man-netguard-app-co");
    fake.fail.guard = true;
    fake.calls.length = 0;
    await expect(api.reconcileGuards()).rejects.toThrow();
    expect(runner.state).toBe("running");
    expect(fake.calls.filter((c) => /^(pause|stop|remove) /.test(c))).toEqual([]);
    expect((await api.list())[0]).toMatchObject({ guard: "retrying", guardReason: expect.any(String) });
  });

  it("DR-007 row 2: a restarted runner is paused, reported frozen after the wait, and unpaused when its guard is back", async () => {
    let t = 1_000_000;
    const fake = fakeDocker();
    const api = launcher({ ...config(), now: () => t, guardFreezeAfterMs: 120_000 }, fake.docker);
    await api.put("app-co", TOKEN);
    const runner = fake.containers.get("boss-man-runner-app-co")!;
    await fake.docker.restart(runner.id);
    fake.fail.guard = true;
    await expect(api.reconcileGuards()).rejects.toThrow();
    expect(runner.state).toBe("paused");
    expect((await api.list())[0]!.guard).toBe("retrying");
    t += 121_000;
    await expect(api.reconcileGuards()).rejects.toThrow();
    expect((await api.list())[0]!.guard).toBe("frozen");
    expect(runner.state).toBe("paused");
    fake.fail.guard = false;
    t += 61_000;
    expect(await api.reconcileGuards()).toEqual(["app-co"]);
    expect(runner.state).toBe("running");
    expect((await api.list())[0]!.guard).toBe("on");
  });

  it("DR-007: a host that refuses to pause gets the runner stopped (kept, not removed) and reported frozen", async () => {
    const fake = fakeDocker();
    const api = launcher(config(), fake.docker);
    await api.put("app-co", TOKEN);
    const runner = fake.containers.get("boss-man-runner-app-co")!;
    await fake.docker.restart(runner.id);
    fake.fail.guard = true;
    fake.fail.pause = true;
    const err = (await api.reconcileGuards().catch((e: Error) => e)) as Error;
    // BOS-3769: the raw Docker text stays in the log; the owner is told what to press.
    expect(err.message).toContain("this machine can't pause it, so it was stopped with its work kept");
    expect(err.message).toContain("Settings → Server and runner → Runner → Start runner");
    expect(err.message).not.toContain("freezer");
    expect(err.message).not.toContain("refused to pause");
    expect(fake.containers.has("boss-man-runner-app-co")).toBe(true);
    expect(runner.state).toBe("exited");
    expect((await api.list())[0]!.guard).toBe("frozen");
  });

  it("DR-007 row 3: with the guard image missing, the old guard isn't removed", async () => {
    const fake = fakeDocker();
    const api = launcher(config(), fake.docker);
    await api.put("app-co", TOKEN);
    const oldGuard = fake.containers.get("boss-man-netguard-app-co")!;
    oldGuard.state = "exited";
    fake.fail.guardImage = true;
    const err = (await api.reconcileGuards().catch((e: Error) => e)) as Error;
    // BOS-3769: a plain next step, with neither the image's name, a Docker command nor a file path.
    expect(err.message).toContain("The network guard program isn't on this machine");
    expect(err.message).toContain("Open Settings → Server and runner → Updates → Build and update runners");
    expect(err.message).not.toContain("docker");
    expect(err.message).not.toContain("docs/");
    expect(fake.containers.get("boss-man-netguard-app-co")?.id).toBe(oldGuard.id);
    expect(fake.containers.get("boss-man-runner-app-co")?.state).toBe("running");
  });

  it("BOS-3769: an image install is told to install the next release, not to build the runner", async () => {
    const fake = fakeDocker();
    fake.fail.guardImage = true;
    const cfg = { ...config(), netguardImage: `ghcr.io/example/boss-man-netguard@sha256:${"a".repeat(64)}` };
    const err = (await launcher(cfg, fake.docker).put("app-co", TOKEN).catch((e: Error) => e)) as Error;
    expect(err.message).toContain("Install the next Boss Man release from Settings → Server and runner → Updates; it brings the new images");
    expect(err.message).not.toContain("Build and update runners");
    expect(err.message).not.toContain("docker");
  });

  it("a host that can't load nftables: auto keeps the runner and says 'unavailable', enforce refuses it, off skips the guard", async () => {
    const auto = fakeDocker();
    auto.fail.nft = true;
    const a = launcher(config(), auto.docker);
    await a.put("app-co", TOKEN);
    expect(auto.containers.has("boss-man-runner-app-co")).toBe(true);
    expect((await a.list()).map((r) => [r.slug, r.guard])).toEqual([["app-co", "unavailable"]]);
    auto.calls.length = 0;
    expect(await a.reconcileGuards()).toEqual([]);
    expect(auto.calls.filter((c) => c.startsWith("create"))).toEqual([]);

    const enforce = fakeDocker();
    enforce.fail.nft = true;
    const err = (await launcher({ ...config(), guardMode: "enforce" }, enforce.docker).put("app-co", TOKEN).catch((e: Error) => e)) as Error & { status?: number };
    expect(err.status).toBe(502);
    // BOS-3769: the setting keeps its name, and the owner is told where it goes and what turning it off costs.
    expect(err.message).toContain("can't load firewall rules");
    expect(err.message).toContain("BOSSMAN_NETGUARD=auto");
    expect(err.message).toContain("off to turn it off");
    expect(err.message).toContain("agents could reach your home network");
    expect(enforce.containers.has("boss-man-runner-app-co")).toBe(false);

    const off = fakeDocker();
    const o = launcher({ ...config(), guardMode: "off" }, off.docker);
    await o.put("app-co", TOKEN);
    expect([...off.containers.keys()]).toEqual(["boss-man-runner-app-co"]);
    expect((await o.list())[0]!.guard).toBe("off");
  });

  it("keeps guard work for one company in order: a reconcile during a restart can't collide with it", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const api = launcher(cfg, fake.docker);
    await api.put("app-co", TOKEN);
    fake.fail.slow = true;
    // The runner restarted by itself, so the timer wants a guard while a restart and a recreate are also in flight.
    await fake.docker.restart(fake.containers.get("boss-man-runner-app-co")!.id);
    const results = await Promise.allSettled([api.reconcileGuards(), api.restart("app-co"), api.reconcileGuards(), api.recreate("app-co"), api.restart("app-co")]);
    expect(results.map((r) => r.status)).toEqual(Array(5).fill("fulfilled"));
    expect(fake.containers.has("boss-man-runner-app-co")).toBe(true);
    expect(fake.containers.get("boss-man-netguard-app-co")!.state).toBe("running");
  });

  it("keeps a company's tool-server allow list in a folder only the guard sees", async () => {
    const s = await serve();
    const file = path.join(s.cfg.dataRoot, "companies/app-co/netguard/allow");
    await s.call("PUT", "/runners/app-co", { token: TOKEN, allow: ["crawl4ai.lan:11235"] });
    expect(readFileSync(file, "utf8")).toBe("crawl4ai.lan:11235\n");
    expect((await s.call("PUT", "/runners/app-co/allow", { allow: ["a.lan:1", "192.168.1.9:8080"] })).status).toBe(200);
    expect(readFileSync(file, "utf8")).toBe("a.lan:1\n192.168.1.9:8080\n");
    // Anything that isn't host:port is refused, so it can't reach the firewall rules.
    for (const bad of [["a b:1"], ["x:99999"], ["host"], ["192.168.0.0/16:80"], ["a:1\nb:2"], "a:1"]) expect((await s.call("PUT", "/runners/app-co/allow", { allow: bad })).status).toBe(400);
    expect(readFileSync(file, "utf8")).toBe("a.lan:1\n192.168.1.9:8080\n");
    expect((await s.call("PUT", "/runners/app-co/allow", { allow: [], token: "x" })).status).toBe(200);
    expect(parseAllow("a:1, b:2 a:1")).toEqual(["a:1", "b:2"]);
    // BOS-3769: a bad BOSSMAN_NETGUARD_ALLOW entry names the setting and shows an example, in plain words.
    expect(() => parseAllow("foo", "BOSSMAN_NETGUARD_ALLOW")).toThrow("BOSSMAN_NETGUARD_ALLOW has an entry that isn't written as host:port: foo (for example example.com:443). The launcher didn't start; fix that line in your settings file.");
    expect(() => parseAllow("foo")).toThrow("An allowed address isn't written as host:port: foo (for example example.com:443).");
    expect(() => parseAllow("foo")).not.toThrow("Not a host:port: foo");
    expect(parseGuardMode(undefined)).toBe("auto");
    expect(() => parseGuardMode("maybe")).toThrow();
  });

  it("marks the allow-file entries the owner trusted for private addresses (BOS-708)", async () => {
    const s = await serve();
    const file = path.join(s.cfg.dataRoot, "companies/app-co/netguard/allow");
    // An entry in `private` is written with the marker; an entry not in it stays plain.
    expect((await s.call("PUT", "/runners/app-co/allow", { allow: ["lan.local:8080", "evil.example.org:5432"], private: ["lan.local:8080"] })).status).toBe(200);
    expect(readFileSync(file, "utf8")).toBe("lan.local:8080 private\nevil.example.org:5432\n");
    // A trusted entry that isn't in the allow list does nothing (it can't open a port on its own).
    expect((await s.call("PUT", "/runners/app-co/allow", { allow: ["a.lan:1"], private: ["ghost.lan:2"] })).status).toBe(200);
    expect(readFileSync(file, "utf8")).toBe("a.lan:1\n");
    // The token PUT takes the same marker body.
    await s.call("PUT", "/runners/app-co", { token: TOKEN, allow: ["lan.local:8080"], private: ["lan.local:8080"] });
    expect(readFileSync(file, "utf8")).toBe("lan.local:8080 private\n");
    // A bad `private` body is refused, like a bad `allow`.
    expect((await s.call("PUT", "/runners/app-co/allow", { allow: ["a.lan:1"], private: ["x:99999"] })).status).toBe(400);
    expect(parseTrusted(["a:1"]).has("a:1")).toBe(true);
  });

  describe("network hold (BOS-576): no runner is on its network before its guard is loaded", () => {
    const unsafe = (timeline: string[]) => timeline.filter((t) => t.endsWith("started on a network") || t.endsWith("connected, unguarded"));

    it("on every create path: put, restart, recreate, the drain's recreate-all and the self-heal", async () => {
      const cfg = config();
      const fake = fakeDocker();
      const api = launcher(cfg, fake.docker);
      await api.put("app-co", TOKEN);
      await api.put("homelab", TOKEN);
      await api.restart("app-co");
      await api.recreate("app-co");
      await api.recreateAll();
      fake.containers.delete("boss-man-runner-homelab"); // gone, token left: the self-heal makes it again
      expect(await api.healMissing(1_000)).toEqual(["homelab"]);
      expect(fake.timeline.filter((t) => t.endsWith("started off the network"))).toHaveLength(7);
      expect(fake.timeline.filter((t) => t.endsWith("connected, guarded"))).toHaveLength(7);
      expect(unsafe(fake.timeline)).toEqual([]);
      for (const slug of ["app-co", "homelab"]) expect(fake.containers.get(`boss-man-runner-${slug}`)!.networks).toEqual(new Set(["boss-man_default"]));
    });

    it("a guard that keeps failing never lets its runner onto the network, through put, restart and every self-heal try", async () => {
      const cfg = config();
      const fake = fakeDocker();
      const api = launcher(cfg, fake.docker);
      await api.put("app-co", TOKEN);
      fake.timeline.length = 0;
      fake.fail.guard = true;
      await expect(api.restart("app-co")).rejects.toThrow();
      await expect(api.put("app-co", TOKEN)).rejects.toThrow();
      for (const at of [1_000, 12_000, 40_000, 100_000, 300_000, 700_000]) await expect(api.healMissing(at)).rejects.toThrow("app-co");
      fake.fail.guard = false;
      fake.fail.hang = true; // a guard that never gets its rules in
      await expect(api.healMissing(1_100_000)).rejects.toThrow("took too long to start");
      expect(fake.timeline.filter((t) => t.includes("connected"))).toEqual([]);
      expect(unsafe(fake.timeline)).toEqual([]);
      expect(fake.timeline.length).toBeGreaterThanOrEqual(8);
      expect(fake.containers.has("boss-man-runner-app-co")).toBe(false);
    });

    it("a runner whose network can't be connected is removed, and reconcile puts back one the launcher left off its network", async () => {
      const cfg = config();
      const fake = fakeDocker();
      const api = launcher(cfg, fake.docker);
      fake.fail.connect = true;
      await expect(api.put("app-co", TOKEN)).rejects.toThrow("network");
      expect(fake.containers.has("boss-man-runner-app-co")).toBe(false);
      fake.fail.connect = false;
      await api.put("app-co", TOKEN);
      // The launcher stopped between hold and release: guarded, but off its network.
      const id = fake.containers.get("boss-man-runner-app-co")!.id;
      await fake.docker.disconnect("boss-man_default", id);
      fake.calls.length = 0;
      expect(await api.reconcileGuards()).toEqual(["app-co"]);
      expect(fake.calls.filter((c) => !c.startsWith("inspect") && !c.startsWith("list"))).toEqual([`connect ${id}`, `signal ${fake.containers.get("boss-man-netguard-app-co")!.id} USR1`]);
      expect(await api.reconcileGuards()).toEqual([]);
    });

    it("a runner Docker restarted by itself is taken off the network while its new guard loads", async () => {
      const cfg = config();
      const fake = fakeDocker();
      const api = launcher(cfg, fake.docker);
      await api.put("app-co", TOKEN);
      const id = fake.containers.get("boss-man-runner-app-co")!.id;
      await fake.docker.restart(id);
      fake.calls.length = 0;
      expect(await api.reconcileGuards()).toEqual(["app-co"]);
      const order = fake.calls.filter((c) => /^(disconnect|create|start|connect)/.test(c));
      expect(order).toEqual([`disconnect ${id}`, "create boss-man-netguard-app-co", expect.stringMatching(/^start /), `connect ${id}`]);
      expect(fake.timeline.at(-1)).toBe(`runner ${id} connected, guarded`);
    });

    it("with the guard off nothing is held; on a host that can't load nftables (auto) the runner still gets its network", async () => {
      const off = fakeDocker();
      await launcher({ ...config(), guardMode: "off" }, off.docker).put("app-co", TOKEN);
      expect(off.calls.filter((c) => /^(disconnect|connect|signal)/.test(c))).toEqual([]);
      // The installer runs first (id1), then the runner (id2) starts on the network, with the guard off.
      expect(off.timeline).toEqual(["runner id2 started on a network"]);

      const auto = fakeDocker();
      auto.fail.nft = true;
      const a = launcher(config(), auto.docker);
      await a.put("app-co", TOKEN);
      expect(auto.containers.get("boss-man-runner-app-co")!.networks).toEqual(new Set(["boss-man_default"]));
      // Its guard exited (3), so it isn't woken.
      expect(auto.calls.filter((c) => c.startsWith("signal"))).toEqual([]);
      expect(await a.reconcileGuards()).toEqual([]);
    });
  });

  it("treats a removal racing another ('already in progress') as success once the container is gone, and a problem only if it is still there", async () => {
    const cfg = config();
    const fake = fakeDocker();
    const settle = new Map<string, boolean>();
    // A stand-in for Docker's answer while another removal of the same container is finishing: the remove waits,
    // and the container is gone a moment later (finished = true) or stays and the remove fails (finished = false).
    const racing: Docker = {
      ...fake.docker,
      async remove(id) {
        if (!settle.has(id)) return fake.docker.remove(id);
        await new Promise((r) => setTimeout(r, 1000));
        if (settle.get(id)) {
          for (const [name, c] of fake.containers) if (c.id === id) fake.containers.delete(name);
          return;
        }
        throw new DockerError(409, "Removing the runner failed: Docker is still removing the old container after a minute. Wait a minute and run the update again.");
      },
    };
    const api = launcher(cfg, racing);
    await api.put("app-co", TOKEN);
    const old = fake.containers.get("boss-man-runner-app-co")!.id;

    // Gone by the time it is looked at: the new runner is made and the old one is not reported as a failure.
    settle.set(old, true);
    fake.containers.delete("boss-man-netguard-app-co");
    await expect(api.recreate("app-co")).resolves.toMatchObject({ slug: "app-co" });
    const fresh = fake.containers.get("boss-man-runner-app-co")!.id;
    expect(fresh).not.toBe(old);
  }, 20_000);

  it("reports the guard mode and its BOSSMAN_NETGUARD_ALLOW entries on GET /netguard, and nothing else (BOS-770)", async () => {
    const cfg = { ...config(), guardMode: "enforce" as const, guardAllow: parseAllow("git.example.lan:3000 penpot.example.lan:9001") };
    const server = launcherServer(launcher(cfg, fakeDocker().docker), Buffer.from(KEY), () => undefined);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => new Promise((r) => server.close(() => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/netguard`, { headers: { authorization: `Bearer ${KEY}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mode: "enforce", allow: ["git.example.lan:3000", "penpot.example.lan:9001"] });
    expect((await fetch(`${base}/netguard`, {})).status).toBe(401);
    expect((await fetch(`${base}/netguard`, { method: "POST", headers: { authorization: `Bearer ${KEY}` } })).status).toBe(405);
    // No list set: an empty list and the default mode.
    expect(launcher(config(), fakeDocker().docker).netguard()).toEqual({ mode: "auto", allow: [] });
  });

  it("reports on GET /busy that a runner is being made, so the updater can wait (BOS-1227)", async () => {
    const fake = fakeDocker();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const docker = { ...fake.docker, create: async (...a: Parameters<typeof fake.docker.create>) => (await gate, fake.docker.create(...a)) };
    const api = launcher({ ...config(), guardMode: "off" as const }, docker);
    const server = launcherServer(api, Buffer.from(KEY), () => undefined);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => new Promise((r) => server.close(() => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = () => fetch(`${base}/busy`, { headers: { authorization: `Bearer ${KEY}` } }).then((r) => r.json());
    expect(await get()).toEqual({ busy: false, jobs: 0 });
    const putting = api.put("app-co", "t".repeat(40));
    expect(await get()).toEqual({ busy: true, jobs: 1 });
    release();
    await putting;
    expect(await get()).toEqual({ busy: false, jobs: 0 });
    expect((await fetch(`${base}/busy`, {})).status).toBe(401);
    expect((await fetch(`${base}/busy`, { method: "POST", headers: { authorization: `Bearer ${KEY}` } })).status).toBe(405);
  });
});
