// BOS-4038 (the CEO's added check from BOS-4032): production and staging on one host each count the other's runners as "other
// limits" (hostContainers reads the limit Docker shows now). Two real launchers share one stand-in Docker and plan their
// runners in turn, pass after pass, as the server's once-a-minute push makes them. Each pass recreates every runner at the
// size its launcher plans, so the next pass sees the other install's new limits. The sizes must settle at the same values and
// never ratchet down, and the two installs together must stay within host − reserve. Made-up names and sizes only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ContainerInfo, ContainerSummary, Docker } from "../src/docker.js";
import { launcher } from "../src/launcher.js";
import { hostReserveBytes, type LauncherConfig } from "../src/spec.js";

const GIB = 1024 ** 3;
const TOKEN = `bmr_${"t".repeat(43)}`;

type Box = { id: string; name: string; labels: Record<string, string>; memory: number; running: boolean };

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
      return b ? ({ Id: b.id, Name: `/${b.name}`, Config: { Labels: b.labels, Env: [] }, HostConfig: { Memory: b.memory }, Mounts: [], State: { Status: b.running ? "running" : "exited", ExitCode: 0 }, NetworkSettings: { Networks: {} } } as ContainerInfo) : null;
    },
    async create(name: string, spec: { Labels: Record<string, string>; HostConfig: { Memory?: number } }) {
      if (boxes.has(name)) throw new Error(`409 name conflict: ${name}`);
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
  /** A container Boss Man's compose files made: a server or database, with the limit compose gives it (0 = none). */
  const addFixed = (name: string, memory: number) => boxes.set(name, { id: `id${++n}`, name, labels: {}, memory, running: true });
  return { docker, boxes, addFixed };
}

const config = (stack: string | undefined, hostGib: number, companies: LauncherConfig["companies"]): LauncherConfig => ({
  dataRoot: mkdtempSync(path.join(tmpdir(), "bm-two-installs-")),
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
    it(`${c.name}: the sizes settle, the total never falls pass to pass, and fits in host − reserve`, async () => {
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
      // Settled, both installs together with their servers and databases are within the machine less its reserve.
      expect(total(last) + fixed, "settled sizes and the servers' and databases' limits").toBeLessThanOrEqual(c.hostGib * GIB - reserve);
      // Staging's server and database are counted in production's host total, by name, so the server's over-the-machine card
      // (runnerMemoryOverText lists every entry of `others`) names them when staging takes the host over.
      const seen = (await prod.checks()).budget?.others.map((o) => `${o.name} ${o.memoryBytes / GIB}`) ?? [];
      expect(seen).toContain(`boss-man-staging-server-1 ${c.stagingServerDb[0]! / GIB}`);
      expect(seen).toContain(`boss-man-staging-db-1 ${c.stagingServerDb[1]! / GIB}`);
      // Every runner keeps at least 1 GB (the floor), so none is starved to nothing.
      for (const [name, bytes] of Object.entries(last)) expect(bytes, name).toBeGreaterThanOrEqual(GIB);
    });
  }
});
