// BOS-4103: the compose files now give the server (3g) and the database (2g) a memory limit. The host reserve (15% of the host) is
// already kept back for exactly these two, so the launcher must not take their limits off the runners' room a second time: that
// would shrink every runner for a ceiling that is not being used (they read 0.15 to 0.55 GB and about 1 GB). Made-up names and sizes.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ContainerInfo, ContainerSummary, Docker } from "../src/docker.js";
import { launcher } from "../src/launcher.js";
import { ownServerOrDb, planMemory, type HostContainer, type LauncherConfig } from "../src/spec.js";
import { launcherSpec, type SwapReady } from "../../updater/src/spec.js";

const GIB = 1024 ** 3;
const TOKEN = `bmr_${"t".repeat(43)}`;
const SERVER_LIMIT = 3 * GIB;
const DB_LIMIT = 2 * GIB;

const base: LauncherConfig = { dataRoot: "/mnt/data", network: "boss-man_default", serverUrl: "ws://server:3100/api/runner/connect", memoryBytes: 4 * GIB, pidsLimit: 4096 };
const companies = { big: { agents: 15, checks: true }, small1: { agents: 1, checks: true }, small2: { agents: 1, checks: true } };
const slugs = Object.keys(companies).sort();
const cfg: LauncherConfig = { ...base, requestedSlots: 1, requestedAgents: 17, guardMode: "off", companies, hostMemoryBytes: 40 * GIB };
const tool: HostContainer = { name: "some-tool", memoryBytes: 6 * GIB };

describe("planMemory: the server's and database's limits are covered by the reserve (BOS-4103)", () => {
  it("leaves every runner's planned size and the room unchanged when the server and database get limits", () => {
    const without = planMemory(cfg, slugs, [tool, { name: "boss-man-server-1", memoryBytes: 0, reserved: true }, { name: "boss-man-db-1", memoryBytes: 0, reserved: true }]);
    const withLimits = planMemory(cfg, slugs, [tool, { name: "boss-man-server-1", memoryBytes: SERVER_LIMIT, reserved: true }, { name: "boss-man-db-1", memoryBytes: DB_LIMIT, reserved: true }]);
    expect(withLimits.sizes).toEqual(without.sizes);
    expect(withLimits.budget!.budgetBytes).toBe(without.budget!.budgetBytes);
    expect(withLimits.budget!.otherLimitedBytes).toBe(6 * GIB);
    expect(withLimits.budget!.others.map((o) => o.name)).toEqual(["some-tool"]);
    expect(withLimits.budget!.unlimited).toEqual([]);
    expect(withLimits.budget!.reserved.map((o) => `${o.name} ${o.memoryBytes / GIB}`)).toEqual(["boss-man-server-1 3", "boss-man-db-1 2"]);
  });

  it("is a real check: the same limits counted as other containers take 5 GB off the room and shrink the big runner", () => {
    // This is what the planner did before BOS-4103 for any limited container, and what it would do again if the leave-out broke.
    // A tight host (20 GB, 4 GB reserve) so the big company's runner is the one that is cut.
    const tight: LauncherConfig = { ...cfg, hostMemoryBytes: 20 * GIB };
    const covered = planMemory(tight, slugs, [{ name: "boss-man-server-1", memoryBytes: SERVER_LIMIT, reserved: true }, { name: "boss-man-db-1", memoryBytes: DB_LIMIT, reserved: true }]);
    const counted = planMemory(tight, slugs, [{ name: "boss-man-server-1", memoryBytes: SERVER_LIMIT }, { name: "boss-man-db-1", memoryBytes: DB_LIMIT }]);
    expect(covered.budget!.budgetBytes - counted.budget!.budgetBytes).toBe(5 * GIB);
    expect(counted.sizes.big!.memoryBytes).toBeLessThan(covered.sizes.big!.memoryBytes);
  });
});

describe("ownServerOrDb: which containers are this install's own server and database", () => {
  const project = { composeProject: "boss-man" };
  it("a source install: the server, either blue/green colour and the database of this launcher's compose project", () => {
    for (const service of ["server", "server-blue", "server-green", "db"]) {
      expect(ownServerOrDb({ "com.docker.compose.project": "boss-man", "com.docker.compose.service": service }, project), service).toBe(true);
    }
  });
  it("other services of the project, and another project's server and database (staging), are still counted", () => {
    for (const service of ["proxy", "backup", "launcher", "updater", "runner-app-co"]) {
      expect(ownServerOrDb({ "com.docker.compose.project": "boss-man", "com.docker.compose.service": service }, project), service).toBe(false);
    }
    expect(ownServerOrDb({ "com.docker.compose.project": "boss-man-staging", "com.docker.compose.service": "server" }, project)).toBe(false);
    expect(ownServerOrDb({ "com.docker.compose.project": "boss-man-staging", "com.docker.compose.service": "db" }, project)).toBe(false);
  });
  it("an image install's server colours (made by the updater) carry this install's label and a colour", () => {
    const image = { installLabel: "com.bossman.install=boss-man" };
    expect(ownServerOrDb({ "com.bossman.install": "boss-man", "com.bossman.colour": "blue" }, image)).toBe(true);
    // Another install's colour, or one with no colour (a runner, a guard), is not.
    expect(ownServerOrDb({ "com.bossman.install": "other", "com.bossman.colour": "blue" }, image)).toBe(false);
    expect(ownServerOrDb({ "com.bossman.install": "boss-man" }, image)).toBe(false);
  });
  it("a launcher that can't read its own project leaves nothing out, so the limits are counted", () => {
    expect(ownServerOrDb({ "com.docker.compose.project": "boss-man", "com.docker.compose.service": "server" }, {})).toBe(false);
    expect(ownServerOrDb(undefined, project)).toBe(false);
  });
});

// The same, through a real launcher on a stand-in Docker: what it reads from container labels, what it plans, what it makes.
type Box = { id: string; name: string; labels: Record<string, string>; memory: number; running: boolean };
function host() {
  const boxes = new Map<string, Box>();
  /** What each container uses now, by name (what `docker stats` would show). */
  const use = new Map<string, number>();
  let n = 0;
  const find = (ref: string) => boxes.get(ref) ?? [...boxes.values()].find((b) => b.id === ref);
  const summary = (b: Box) => ({ Id: b.id, Names: [`/${b.name}`], Image: "x", ImageID: "img", State: b.running ? "running" : "exited", Status: "", Labels: b.labels, Created: 0 }) as ContainerSummary;
  const docker = {
    async list(label: string) {
      const [k, v] = label.split("=");
      return [...boxes.values()].filter((b) => b.labels[k!] === v).map(summary);
    },
    async listRunning() {
      return [...boxes.values()].filter((b) => b.running).map(summary);
    },
    async inspect(ref: string) {
      const b = find(ref);
      return b ? ({ Id: b.id, Name: `/${b.name}`, Config: { Labels: b.labels, Env: [] }, HostConfig: { Memory: b.memory }, Mounts: [], State: { Status: b.running ? "running" : "exited", ExitCode: 0 }, NetworkSettings: { Networks: {} } } as ContainerInfo) : null;
    },
    async memoryUse(ref: string) {
      const b = find(ref);
      return b && use.has(b.name) ? { usedBytes: use.get(b.name)!, limitBytes: b.memory } : null;
    },
    async create(name: string, spec: { Labels: Record<string, string>; HostConfig: { Memory?: number } }) {
      const id = `id${++n}`;
      boxes.set(name, { id, name, labels: spec.Labels, memory: spec.HostConfig.Memory ?? 0, running: false });
      return id;
    },
    async start(id: string) {
      const b = find(id);
      if (b) b.running = !b.labels["boss-man.claude-pack"];
    },
    async wait() {
      return { stopped: true, exitCode: 0 };
    },
    async remove(id: string) {
      for (const [name, b] of boxes) if (b.id === id) boxes.delete(name);
    },
    async hostInfo() {
      return { dockerVersion: "27.0.1", osType: "linux" };
    },
    async imageId() {
      return "img";
    },
    async createVolume() {},
  } as unknown as Docker;
  const add = (name: string, memory: number, labels: Record<string, string>) => boxes.set(name, { id: `id${++n}`, name, labels, memory, running: true });
  return { docker, boxes, add, use };
}

const dataRoots: string[] = [];
afterEach(() => {
  for (const d of dataRoots.splice(0)) rmSync(d, { recursive: true, force: true });
});
const liveConfig = (composeProject: string | undefined): LauncherConfig => ({
  ...cfg,
  dataRoot: (() => {
    const d = mkdtempSync(path.join(tmpdir(), "bm-server-db-limits-"));
    dataRoots.push(d);
    return d;
  })(),
  ...(composeProject ? { composeProject } : {}),
});
const srv = (project: string, service: string) => ({ "com.docker.compose.project": project, "com.docker.compose.service": service });

/** What each runner is made with after one launcher puts every company, with the server and database as given. */
async function runnerLimits(composeProject: string | undefined, serverDb: Array<[string, number, Record<string, string>]>) {
  const h = host();
  for (const [name, memory, labels] of serverDb) h.add(name, memory, labels);
  h.add("some-tool", 6 * GIB, {});
  const l = launcher(liveConfig(composeProject), h.docker);
  for (const slug of slugs) await l.put(slug, TOKEN);
  const limits = Object.fromEntries([...h.boxes.values()].filter((b) => b.labels["boss-man.company"] && b.labels["boss-man.launcher"]).map((b) => [b.name, b.memory]));
  return { limits, budget: (await l.checks()).budget! };
}

describe("a launcher on a stand-in Docker (BOS-4103)", () => {
  it("makes every runner the same size whether the server and database have the new limits or none", async () => {
    const none = await runnerLimits("boss-man", [["boss-man-server-1", 0, srv("boss-man", "server")], ["boss-man-db-1", 0, srv("boss-man", "db")]]);
    const limited = await runnerLimits("boss-man", [["boss-man-server-1", SERVER_LIMIT, srv("boss-man", "server")], ["boss-man-db-1", DB_LIMIT, srv("boss-man", "db")]]);
    expect(Object.keys(none.limits).length).toBe(3);
    expect(limited.limits).toEqual(none.limits);
    expect(limited.budget.budgetBytes).toBe(none.budget.budgetBytes);
    expect(limited.budget.reserved.map((o) => o.name).sort()).toEqual(["boss-man-db-1", "boss-man-server-1"]);
    expect(limited.budget.others.map((o) => o.name)).toEqual(["some-tool"]);
  });

  it("counts a staging stack's server and database in full: they are not this install's reserve", async () => {
    const staging = await runnerLimits("boss-man", [
      ["boss-man-server-1", SERVER_LIMIT, srv("boss-man", "server")],
      ["boss-man-db-1", DB_LIMIT, srv("boss-man", "db")],
      ["boss-man-staging-server-1", 3 * GIB, srv("boss-man-staging", "server")],
      ["boss-man-staging-db-1", 1 * GIB, srv("boss-man-staging", "db")],
    ]);
    expect(staging.budget.others.map((o) => o.name).sort()).toEqual(["boss-man-staging-db-1", "boss-man-staging-server-1", "some-tool"]);
    expect(staging.budget.otherLimitedBytes).toBe((6 + 3 + 1) * GIB);
  });

  it("reports what the server and database use now with GET /checks, and not while making a runner", async () => {
    const h = host();
    h.add("boss-man-server-1", SERVER_LIMIT, srv("boss-man", "server"));
    h.add("boss-man-db-1", DB_LIMIT, srv("boss-man", "db"));
    h.add("boss-man-nolimit-1", 0, srv("boss-man", "server-green")); // no limit: no figure worth warning on
    h.use.set("boss-man-server-1", 0.5 * GIB);
    h.use.set("boss-man-db-1", 1.7 * GIB);
    h.use.set("boss-man-nolimit-1", 9 * GIB);
    const l = launcher(liveConfig("boss-man"), h.docker);
    await l.put("big", TOKEN);
    const read = (await l.checks()).budget!.reserved.map((o) => `${o.name} ${o.memoryBytes / GIB} ${o.usedBytes === undefined ? "-" : o.usedBytes / GIB}`).sort();
    expect(read).toEqual(["boss-man-db-1 2 1.7", "boss-man-nolimit-1 0 -", "boss-man-server-1 3 0.5"]);
  });

  it("on an image install (the updater's launcher has no compose project) leaves out its own database and server, and reads them", async () => {
    // The labels the updater really puts on the launcher it makes, and the environment it gives it.
    const made = launcherSpec(
      { registry: "registry.example.com", installLabel: "com.bossman.install=boss-man", swap: { helpers: { launcherEnv: [], launcherMounts: [] }, socketHostPath: "/var/run/docker.sock", launcherNetwork: "boss-man_launcher" } } as unknown as SwapReady,
      { version: "1.0.0", launcher: "sha256:a", runner: "sha256:b", netguard: "sha256:c" },
    );
    expect(made.Labels).not.toHaveProperty(["com.docker.compose.project"]);
    const installLabel = made.Env.find((e) => e.startsWith("BOSSMAN_INSTALL_LABEL="))!.slice("BOSSMAN_INSTALL_LABEL=".length);
    // docker-compose.images.yml: compose makes the database and labels it with the install; the updater makes the server colour.
    const db = (project: string) => ({ ...srv(project, "db"), "com.bossman.install": project });
    const colour = { "com.bossman.install": "boss-man", "com.bossman.colour": "blue" };

    const run = async (serverLimit: number, dbLimit: number) => {
      const h = host();
      h.add("boss-man-server-blue", serverLimit, colour);
      h.add("boss-man-db-1", dbLimit, db("boss-man"));
      h.add("other-db-1", 1 * GIB, db("other"));
      h.use.set("boss-man-server-blue", 0.5 * GIB);
      h.use.set("boss-man-db-1", 1.7 * GIB);
      const l = launcher({ ...liveConfig(undefined), installLabel }, h.docker);
      for (const slug of slugs) await l.put(slug, TOKEN);
      const limits = Object.fromEntries([...h.boxes.values()].filter((b) => b.labels["boss-man.company"] && b.labels["boss-man.launcher"]).map((b) => [b.name, b.memory]));
      return { limits, budget: (await l.checks()).budget! };
    };
    const none = await run(0, 0);
    const limited = await run(SERVER_LIMIT, DB_LIMIT);
    expect(Object.keys(none.limits).length).toBe(3);
    expect(limited.limits).toEqual(none.limits);
    expect(limited.budget.budgetBytes).toBe(none.budget.budgetBytes);
    expect(limited.budget.others.map((o) => o.name)).toEqual(["other-db-1"]);
    expect(limited.budget.reserved.map((o) => `${o.name} ${o.usedBytes! / GIB}`).sort()).toEqual(["boss-man-db-1 1.7", "boss-man-server-blue 0.5"]);
  });

  it("with its own project unknown, counts the limits (smaller runners, never larger)", async () => {
    const unknown = await runnerLimits(undefined, [["boss-man-server-1", SERVER_LIMIT, srv("boss-man", "server")], ["boss-man-db-1", DB_LIMIT, srv("boss-man", "db")]]);
    expect(unknown.budget.reserved).toEqual([]);
    expect(unknown.budget.otherLimitedBytes).toBe((6 + 3 + 2) * GIB);
  });
});
