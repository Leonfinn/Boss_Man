// BOS-4038 (the CEO's added check from BOS-4032): production and staging on one host each count the other's runners as "other
// limits" (hostContainers reads the limit Docker shows now). Two real launchers share one stand-in Docker and plan their
// runners in turn, pass after pass, as the server's once-a-minute push makes them. Each pass recreates every runner at the
// size its launcher plans, so the next pass sees the other install's new limits. The sizes must settle at the same values and
// never ratchet down, and one runner at its limit beside every other runner idle (BOS-4106) must stay within host − reserve. Made-up names and sizes only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ContainerInfo, ContainerSummary, Docker } from "../src/docker.js";
import { launcher } from "../src/launcher.js";
import { hostReserveBytes, PEER_IDLE_BYTES, RUNNER_FLOOR_BYTES, type LauncherConfig } from "../src/spec.js";

const GIB = 1024 ** 3;
const TOKEN = `bmr_${"t".repeat(43)}`;

type Box = { id: string; name: string; labels: Record<string, string>; env: string[]; memory: number; running: boolean };

/** A stand-in Docker: containers in memory, found by name or id, with the limit each was made with. */
function host() {
  const boxes = new Map<string, Box>();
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
      return b ? ({ Id: b.id, Name: `/${b.name}`, Config: { Labels: b.labels, Env: b.env }, HostConfig: { Memory: b.memory }, Mounts: [], State: { Status: b.running ? "running" : "exited", ExitCode: 0 }, NetworkSettings: { Networks: {} } } as ContainerInfo) : null;
    },
    async create(name: string, spec: { Labels: Record<string, string>; Env?: string[]; HostConfig: { Memory?: number } }) {
      if (boxes.has(name)) throw new Error(`409 name conflict: ${name}`);
      const id = `id${++n}`;
      boxes.set(name, { id, name, labels: spec.Labels, env: spec.Env ?? [], memory: spec.HostConfig.Memory ?? 0, running: false });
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
  /** A container Boss Man's compose files made: a server or database, with the limit compose gives it (0 = none). */
  const addFixed = (name: string, memory: number) => boxes.set(name, { id: `id${++n}`, name, labels: {}, env: [], memory, running: true });
  return { docker, boxes, addFixed };
}

// Every data folder a config below makes, removed after each test.
const dataRoots: string[] = [];
afterEach(() => {
  for (const d of dataRoots.splice(0)) rmSync(d, { recursive: true, force: true });
});

const config = (stack: string | undefined, hostGib: number, companies: LauncherConfig["companies"], envMemoryCap?: number): LauncherConfig => ({
  dataRoot: (() => {
    const d = mkdtempSync(path.join(tmpdir(), "bm-two-installs-"));
    dataRoots.push(d);
    return d;
  })(),
  ...(envMemoryCap !== undefined ? { envMemoryCap } : {}),
  network: "boss-man_default",
  serverUrl: "ws://server:3100/api/runner/connect",
  memoryBytes: 4 * GIB,
  pidsLimit: 4096,
  // The network guards are left out so the figures are round; the guard counts are covered in memory-budget.test.ts.
  guardMode: "off",
  ...(stack ? { stack } : {}),
  hostMemoryBytes: hostGib * GIB,
  requestedSlots: 1,
  requestedAgents: 17,
  companies,
});

type Case = { name: string; hostGib: number; prod: LauncherConfig["companies"]; staging: LauncherConfig["companies"]; prodServerDb: [number, number]; stagingServerDb: [number, number] };
const cases: Case[] = [
  {
    // The 8 Dec setup: production's server and database have no limit, staging's now have the defaults from deploy/staging.yml.
    name: "a 40 GB host with production's three companies and staging's two",
    hostGib: 40,
    prod: { big: { agents: 15, checks: true }, small1: { agents: 1, checks: true }, small2: { agents: 1, checks: true } },
    staging: { stg1: { agents: 2, checks: true }, stg2: { agents: 1, checks: false } },
    prodServerDb: [0, 0],
    stagingServerDb: [3 * GIB, 1 * GIB],
  },
  {
    name: "a small 16 GB host where each install's runners must scale",
    hostGib: 16,
    prod: { a: { agents: 4, checks: true }, b: { agents: 2, checks: true } },
    staging: { s: { agents: 3, checks: true } },
    prodServerDb: [0, 0],
    stagingServerDb: [3 * GIB, 1 * GIB],
  },
  {
    name: "a host where production's server and database also have limits",
    hostGib: 40,
    prod: { big: { agents: 15, checks: true }, small1: { agents: 1, checks: true } },
    staging: { stg1: { agents: 8, checks: true } },
    prodServerDb: [8 * GIB, 2 * GIB],
    stagingServerDb: [3 * GIB, 1 * GIB],
  },
];

describe("two installs on one host plan their runners in turn (BOS-4038, from BOS-4032)", () => {
  for (const c of cases) {
    it(`${c.name}: the sizes settle, the total never falls pass to pass, and one runner beside idle ones fits in host − reserve`, async () => {
      const h = host();
      h.addFixed("boss-man-server-1", c.prodServerDb[0]!);
      h.addFixed("boss-man-db-1", c.prodServerDb[1]!);
      h.addFixed("boss-man-staging-server-1", c.stagingServerDb[0]!);
      h.addFixed("boss-man-staging-db-1", c.stagingServerDb[1]!);
      const prod = launcher(config(undefined, c.hostGib, c.prod), h.docker);
      const staging = launcher(config("staging", c.hostGib, c.staging), h.docker);
      const limits = () => Object.fromEntries([...h.boxes.values()].filter((b) => b.labels["boss-man.company"]).map((b) => [b.name, b.memory]));
      const passes: Array<Record<string, number>> = [];
      for (let pass = 0; pass < 10; pass++) {
        for (const slug of Object.keys(c.prod!)) await prod.put(slug, TOKEN);
        for (const slug of Object.keys(c.staging!)) await staging.put(slug, TOKEN);
        passes.push(limits());
      }
      const reserve = hostReserveBytes({ hostMemoryBytes: c.hostGib * GIB });
      const fixed = c.prodServerDb[0]! + c.prodServerDb[1]! + c.stagingServerDb[0]! + c.stagingServerDb[1]!;
      const total = (p: Record<string, number>) => Object.values(p).reduce((t, b) => t + b, 0);
      // What this catches: a ratchet, where each install shrinks its runners to make room for the other's last size and the
      // other then does the same, so every pass is smaller than the one before until nothing is left. Pass 1 is the first
      // install planning with nothing beside it, so it is allowed to be larger than every later pass.
      // They settle: the last passes are identical. On the small host the shares move one SIZE_STEP_BYTES (256 MB) a pass
      // between the installs before they stop, which takes 7 passes; 10 are run so a drift that never stops shows.
      const last = passes.at(-1)!;
      for (let i = passes.length - 3; i < passes.length; i++) expect(passes[i], `pass ${i + 1} against the last pass`).toEqual(last);
      // No ratchet down: from the second pass on, the runners together never fall from one pass to the next.
      for (let i = 2; i < passes.length; i++) expect(total(passes[i]!), `all runners on pass ${i + 1} against pass ${i}`).toBeGreaterThanOrEqual(total(passes[i - 1]!));
      // Settled, BOS-4106's rule holds for both installs together: a runner's limit is a ceiling, not a booking, so ONE runner at
      // its limit, with every other Boss Man runner (either install's) idle at PEER_IDLE_BYTES and every server and database full,
      // is within the machine less its reserve. (The runners' limits together may pass it; two busy at once can use the reserve.)
      // The 1 GB floor is allowed on a host too small for it, as planMemory's `over` says.
      const runnerLimits = Object.entries(last);
      for (const [name, bytes] of runnerLimits) {
        const peersIdle = runnerLimits.filter(([other]) => other !== name).reduce((t, [, b]) => t + Math.min(b, PEER_IDLE_BYTES), 0);
        const room = c.hostGib * GIB - reserve - fixed - peersIdle;
        expect(bytes, `${name} at its limit beside idle runners and the servers' and databases' limits`).toBeLessThanOrEqual(Math.max(RUNNER_FLOOR_BYTES, room));
      }
      // Staging's server and database are counted in production's host total, by name, so the server's over-the-machine card
      // (runnerMemoryOverText lists every entry of `others`) names them when staging takes the host over.
      const seen = (await prod.checks()).budget?.others.map((o) => `${o.name} ${o.memoryBytes / GIB}`) ?? [];
      expect(seen).toContain(`boss-man-staging-server-1 ${c.stagingServerDb[0]! / GIB}`);
      expect(seen).toContain(`boss-man-staging-db-1 ${c.stagingServerDb[1]! / GIB}`);
      // Every runner keeps at least 1 GB (the floor), so none is starved to nothing.
      for (const [name, bytes] of Object.entries(last)) expect(bytes, name).toBeGreaterThanOrEqual(GIB);
    });
  }

  it("a staging that takes the host over: all of staging's containers are in production's host total, and it says over (criterion 3)", async () => {
    // A 16 GB host. Staging is set up as docs/22-staging.md step 4 says (BOSSMAN_RUNNER_MEMORY=2g, so each staging runner is 2 GB
    // whatever else is on the machine), has five companies, and has its server and database at their 3 GB and 1 GB defaults.
    // Under BOS-4106's ceiling rule production's runner is counted beside staging's server and database at their full limits
    // (3 + 1 = 4 GB) and staging's five runners idle at 1 GB each (5 GB), after the host's 4 GB reserve: 16 - 4 - 4 - 5 = 3 GB,
    // under the 6 GB a runner with agents should have, so it is short and the host says over.
    const h = host();
    h.addFixed("boss-man-server-1", 0);
    h.addFixed("boss-man-db-1", 0);
    h.addFixed("boss-man-staging-server-1", 3 * GIB);
    h.addFixed("boss-man-staging-db-1", 1 * GIB);
    const stagingCompanies = Object.fromEntries(["s1", "s2", "s3", "s4", "s5"].map((s) => [s, { agents: 2, checks: false }]));
    const prod = launcher(config(undefined, 16, { a: { agents: 4, checks: true } }), h.docker);
    const staging = launcher(config("staging", 16, stagingCompanies, 2 * GIB), h.docker);
    for (const slug of Object.keys(stagingCompanies)) await staging.put(slug, TOKEN);
    await prod.put("a", TOKEN);
    const budget = (await prod.checks()).budget!;
    const names = budget.others.map((o) => o.name).sort();
    // Staging's server, database and every staging runner are counted, by container name, so the server's over-the-machine card
    // (runnerMemoryOverText lists every entry of `others`) names them.
    expect(names).toEqual(["boss-man-staging-db-1", "boss-man-staging-runner-s1", "boss-man-staging-runner-s2", "boss-man-staging-runner-s3", "boss-man-staging-runner-s4", "boss-man-staging-runner-s5", "boss-man-staging-server-1"]);
    expect(budget.otherLimitedBytes).toBe((5 * 2 + 3 + 1) * GIB);
    expect(budget.others.filter((o) => o.name.startsWith("boss-man-staging-runner-")).every((o) => o.memoryBytes === 2 * GIB)).toBe(true);
    // Production's unlimited server and database are listed as running with no limit, not counted.
    expect(budget.unlimited).toEqual(["boss-man-db-1", "boss-man-server-1"]);
    // BOS-4106's fields: staging's runners are marked as runners (counted at peerIdleBytes, not their limit); its server and
    // database are not (counted in full).
    expect(budget.peerIdleBytes).toBe(GIB);
    expect(budget.others.filter((o) => o.runner).map((o) => o.name).sort()).toEqual(names.filter((n) => n.startsWith("boss-man-staging-runner-")));
    expect(budget.others.filter((o) => !o.runner).map((o) => o.name).sort()).toEqual(["boss-man-staging-db-1", "boss-man-staging-server-1"]);
    // What is left for production's one runner, and that it is under the least a runner with agents should have: that is why it is over.
    expect(budget.budgetBytes).toBe(budget.hostBytes - budget.reserveBytes - (budget.guardBytes ?? 0) - 4 * GIB - 5 * GIB);
    expect(budget.budgetBytes).toBe(3 * GIB);
    expect(budget.short).toEqual(["a"]);
    expect(budget.over).toBe(true);
    // Production's own runner is cut to what is left, not to nothing.
    expect(budget.runnersBytes).toBeGreaterThanOrEqual(GIB);
  });

  it("BOS-4484: on a realistic busy 39.1 GB host, stopping idle staging frees 6.25 GB and unlocks a 2nd server check slot", async () => {
    // Realistic busy-host shape (BOS-4203): 39.1 GiB host (41,995,321,344 bytes), 3 production companies (main company with
    // 11 agents and Checks at once = 3, plus 2 smaller companies), fixed-limit third-party containers (Penpot ~4.6 GiB +
    // tools ~1.6 GiB), and the staging stack (server 3 GiB, db 1 GiB, launcher 128 MiB, 2 staging runners + 2 staging netguards).
    const h = host();
    const MIB = 1024 ** 2;
    const hostBytes = 41_995_321_344; // 39.11 GiB
    h.addFixed("boss-man-server-1", 0);
    h.addFixed("boss-man-db-1", 0);
    h.addFixed("penpot-backend-1", Math.round(4.6 * GIB));
    h.addFixed("tools-stack-1", Math.round(1.6 * GIB));
    // Staging stack running: 3 GiB server + 1 GiB db + 128 MiB launcher + 2 × 1 GiB idle runners + 2 × 64 MiB netguards = 6.25 GiB.
    h.addFixed("boss-man-staging-server-1", 3 * GIB);
    h.addFixed("boss-man-staging-db-1", 1 * GIB);
    h.addFixed("boss-man-staging-launcher-1", 128 * MIB);
    h.addFixed("boss-man-staging-netguard-s1", 64 * MIB);
    h.addFixed("boss-man-staging-netguard-s2", 64 * MIB);
    const stagingCompanies = { s1: { agents: 2, checks: true }, s2: { agents: 1, checks: false } };
    const prodCompanies = { main: { agents: 11, checks: true }, peer1: { agents: 2, checks: false }, peer2: { agents: 2, checks: false } };
    const prodCfg: LauncherConfig = { ...config(undefined, 39, prodCompanies), hostMemoryBytes: hostBytes, requestedSlots: 3, requestedAgents: 11 };
    const stgCfg: LauncherConfig = { ...config("staging", 39, stagingCompanies, 2 * GIB), hostMemoryBytes: hostBytes, requestedSlots: 1, requestedAgents: 2, guardMode: "off" };
    const prod = launcher(prodCfg, h.docker);
    const staging = launcher(stgCfg, h.docker);
    for (const slug of Object.keys(stagingCompanies)) await staging.put(slug, TOKEN);
    for (const slug of Object.keys(prodCompanies)) await prod.put(slug, TOKEN);

    // With staging UP: main runner is clamped to 18.75 GiB and 1 check slot (cannot fit 2 × 5 GiB checks beside 11 agents).
    const up = await prod.checks();
    const mainUp = up.runners.find((r) => r.slug === "main")!;
    expect(mainUp.plannedSlots).toBe(1);
    expect(mainUp.plannedBytes).toBe(18.75 * GIB);
    const upBudget = up.budget!.budgetBytes;

    // Stop staging (all staging compose containers, runners and netguards removed): production containers are untouched.
    for (const name of [...h.boxes.keys()]) if (name.startsWith("boss-man-staging-")) h.boxes.delete(name);

    // With staging DOWN: 6.25 GiB is freed to production's budget, lifting main's cap from 18.75 GiB to 25 GiB
    // and unlocking 2 check slots (requested 3 needs 28 GiB, so main takes the full 25 GiB ceiling — leaving
    // ~10.6 GiB before RunMemGuard even if 2 full checks peak together at 2 × 5.7 GB + 2 GB base).
    const down = await prod.checks();
    const mainDown = down.runners.find((r) => r.slug === "main")!;
    expect(down.budget!.budgetBytes - upBudget).toBe(6.25 * GIB);
    expect(mainDown.plannedSlots).toBe(2);
    expect(mainDown.plannedBytes).toBe(25 * GIB);
    expect(down.budget!.over).toBe(false);
    // Recreating main applies the 2-slot / 25 GiB budget with no OOM-risk shortfall.
    await prod.recreate("main");
    const after = (await prod.checks()).runners.find((r) => r.slug === "main")!;
    expect(after.slots).toBe(2);
    expect(after.memoryBytes).toBe(25 * GIB);
  });
});
