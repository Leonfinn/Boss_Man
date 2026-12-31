import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

// Compose files use `<<:` merge keys.
const parse = (text: string) => parseYaml(text, { merge: true, logLevel: "error" });

// BOS-395: a container with no memory limit can take the whole host (BOS-392). Keep the limits in compose.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
type Service = { cpu_shares?: number; mem_limit?: string | number; memswap_limit?: string | number; oom_score_adj?: number; profiles?: string[]; command?: string[] };
const services = (file: string): Record<string, Service> => parse(readFileSync(path.join(root, file), "utf8")).services;
// Build-only or parked services that never run a process of their own.
const NOT_RUN = new Set(["netguard"]);

describe("compose memory limits", () => {
  for (const file of ["docker-compose.yml", "deploy/truenas-bluegreen.yml", "deploy/tool-servers.yml", "deploy/penpot.yml", "deploy/ntfy.yml", "deploy/tailscale.yml"]) {
    it(`${file}: every service has a mem_limit`, () => {
      const missing = Object.entries(services(file))
        .filter(([name, s]) => !NOT_RUN.has(name) && s.mem_limit === undefined)
        // Blue/green parks the single server (profiles overridden) and gives the colours the limit through an anchor.
        .map(([name]) => name);
      // An overlay may override a service (parked `server`, `runner-app-co`, `claude-pack`, tailscale's `server`) without
      // repeating the limit, but only if docker-compose.yml already gives that service one. A new service must carry its own.
      const base = file === "docker-compose.yml" ? {} : services("docker-compose.yml");
      const allowed = Object.keys(base).filter((n) => base[n]!.mem_limit !== undefined);
      expect(missing.filter((n) => !allowed.includes(n)), `no mem_limit in ${file}`).toEqual([]);
    });
  }

  it("the runner template carries a limit, no swap and a high OOM score", () => {
    const text = readFileSync(path.join(root, "docker-compose.yml"), "utf8");
    const runner = parse(text)["x-runner"];
    expect(String(runner.mem_limit)).toContain("BOSSMAN_RUNNER_MEMORY");
    expect(String(runner.memswap_limit)).toContain("BOSSMAN_RUNNER_MEMORY");
    expect(runner.oom_score_adj).toBeGreaterThan(0);
  });

  // BOS-4103: the server and database have a default limit, chosen from the highest readings (server 0.55 GB, database about 1.0 GB;
  // host readings of 29 Nov and 5 Dec 2026): 3g and 2g. The same figure is the swap limit, so nothing swaps on top. 0 still means no cap.
  it("server and database have a default limit and no swap on top, and the owner can change or lift it (BOS-4103)", () => {
    const bg = services("deploy/truenas-bluegreen.yml");
    const main = services("docker-compose.yml");
    for (const [n, s] of [["db", main.db], ["server", main.server], ["server-blue", bg["server-blue"]], ["server-green", bg["server-green"]]] as const) {
      const want = n === "db" ? "${BOSSMAN_DB_MEMORY:-2g}" : "${BOSSMAN_SERVER_MEMORY:-3g}";
      expect(String(s!.mem_limit), n).toBe(want);
      expect(String((s as { memswap_limit?: string }).memswap_limit), `${n} swap`).toBe(want);
    }
  });

  it("an image install gives its database and each server colour the same default limits (BOS-4103)", () => {
    const images = parse(readFileSync(path.join(root, "docker-compose.images.yml"), "utf8"));
    const db = images.services.db as Service & { memswap_limit?: string };
    expect(String(db.mem_limit)).toBe("${BOSSMAN_DB_MEMORY:-2g}");
    expect(String(db.memswap_limit)).toBe("${BOSSMAN_DB_MEMORY:-2g}");
    // The updater, not compose, makes the server colours: its figure is in bytes, 3 GiB.
    expect(images.services.updater.environment.UPDATER_SERVER_MEMORY).toBe("${BOSSMAN_SERVER_MEMORY_BYTES:-3221225472}");
    expect(3221225472).toBe(3 * 1024 ** 3);
  });

  it("the comment beside the server's limit no longer says it uses 10-13 GiB today (BOS-4103)", () => {
    for (const file of ["docker-compose.yml", "deploy/truenas-bluegreen.yml"]) {
      expect(readFileSync(path.join(root, file), "utf8"), file).not.toMatch(/uses 10-13 GiB today/);
    }
  });

  it("every server process caps its JS heap from BOSSMAN_SERVER_HEAP_MB, default 1536 MiB (BOS-410)", () => {
    const bg = services("deploy/truenas-bluegreen.yml");
    const main = services("docker-compose.yml");
    for (const [n, s] of [["server", main.server], ["server-blue", bg["server-blue"]], ["server-green", bg["server-green"]]] as const) {
      expect((s as { environment?: Record<string, string> }).environment?.NODE_OPTIONS, n).toBe("--max-old-space-size=${BOSSMAN_SERVER_HEAP_MB:-1536}");
    }
  });

  it("server, database and proxy are protected from the OOM killer", () => {
    const main = services("docker-compose.yml");
    expect(main.db!.oom_score_adj).toBeLessThan(0);
    expect(main.server!.oom_score_adj).toBeLessThan(0);
    const bg = services("deploy/truenas-bluegreen.yml");
    for (const n of ["server-blue", "server-green", "proxy"]) expect(bg[n]!.oom_score_adj, n).toBeLessThan(0);
    expect(bg.proxy!.oom_score_adj).toBeLessThanOrEqual(bg["server-blue"]!.oom_score_adj!);
  });

  // BOS-412: priority, not a cap. Runners get a lower CPU weight than the server, database and proxy; the hard cap is opt-in.
  it("runners have a lower CPU weight than the server, database and proxy, and no cap by default", () => {
    const main = services("docker-compose.yml");
    const runner = parse(readFileSync(path.join(root, "docker-compose.yml"), "utf8"))["x-runner"];
    expect(String(runner.cpu_shares)).toContain("BOSSMAN_RUNNER_CPU_SHARES:-512");
    expect(String(runner.cpus)).toMatch(/^\$\{BOSSMAN_RUNNER_CPUS:-0\}$/);
    const bg = services("deploy/truenas-bluegreen.yml");
    // Unset = Docker default 1024, above the runner weight; only the proxy sets a value (2048). Setting 1024 on db/server would change their config for nothing.
    for (const [n, s] of [["db", main.db], ["server", main.server], ["server-blue", bg["server-blue"]], ["server-green", bg["server-green"]]] as const) {
      expect(s!.cpu_shares ?? 1024, n).toBeGreaterThan(512);
    }
    expect(bg.proxy!.cpu_shares).toBe(2048);
    // The launcher gets the same two settings, so both places a runner is defined agree.
    const launcherEnv = parse(readFileSync(path.join(root, "docker-compose.yml"), "utf8")).services.launcher.environment;
    expect(launcherEnv.BOSSMAN_RUNNER_CPU_SHARES).toContain("BOSSMAN_RUNNER_CPU_SHARES:-512");
    expect(launcherEnv.BOSSMAN_RUNNER_CPUS).toContain("BOSSMAN_RUNNER_CPUS");
    // The reserved core (BOS-586) is off unless the owner turns it on; the launcher works out the threads at runtime.
    expect(launcherEnv.BOSSMAN_RESERVED_THREADS).toContain("BOSSMAN_RESERVED_THREADS:-off");
    // The compose runner passes the check-slot setting on too (BOS-542); empty by default, so an unset setting leaves a hand-made proof file alone.
    expect(String(runner.environment.BOSSMAN_CHECK_SLOTS)).toBe("${BOSSMAN_CHECK_SLOTS:-}");
  });

  // BOS-602: compose passes only the variables it lists, so the profiler's off switch must be listed for every server.
  it("the stall profiler's off switch reaches the single server and both blue/green colours", () => {
    const main = services("docker-compose.yml") as Record<string, Service & { environment?: Record<string, string> }>;
    const bg = services("deploy/truenas-bluegreen.yml") as typeof main;
    for (const [n, s] of [["server", main.server], ["server-blue", bg["server-blue"]], ["server-green", bg["server-green"]]] as const) {
      expect(s!.environment?.BOSSMAN_STALL_PROFILE, n).toBe("${BOSSMAN_STALL_PROFILE:-}");
    }
  });

  // BOS-3938: the off switch for freeing merged tickets' copies is the ticket's rollback, so every way of running the
  // server (single, blue/green, and the image install's updater spec) must pass it on from .env.
  it("the merged-copy release switch reaches every server: single, blue/green and the image install", () => {
    const main = services("docker-compose.yml") as Record<string, Service & { environment?: Record<string, string> }>;
    const bg = services("deploy/truenas-bluegreen.yml") as typeof main;
    for (const [n, s] of [["server", main.server], ["server-blue", bg["server-blue"]], ["server-green", bg["server-green"]]] as const) {
      expect(s!.environment?.BOSSMAN_RELEASE_MERGED_WORKSPACES, n).toBe("${BOSSMAN_RELEASE_MERGED_WORKSPACES:-}");
    }
    const images = parse(readFileSync(path.join(root, "docker-compose.images.yml"), "utf8")).services as Record<string, { environment?: Record<string, string> }>;
    const specEnv = Object.values(images).map((s) => s.environment?.UPDATER_SPEC_ENV).find((v) => typeof v === "string");
    expect(specEnv, "docker-compose.images.yml UPDATER_SPEC_ENV").toBeDefined();
    expect(specEnv!.split("\n").map((l) => l.trim())).toContain("BOSSMAN_RELEASE_MERGED_WORKSPACES=${BOSSMAN_RELEASE_MERGED_WORKSPACES:-}");
  });

  // BOS-4755: the runner messages clean-up settings reach every server, including the packaged install's updater spec.
  it("the runner message clean-up settings reach every server: single, blue/green and the image install", () => {
    const main = services("docker-compose.yml") as Record<string, Service & { environment?: Record<string, string> }>;
    const bg = services("deploy/truenas-bluegreen.yml") as typeof main;
    const names = ["BOSSMAN_RUNNER_EVENTS_DAYS", "BOSSMAN_RUNNER_EVENTS_MAX_BYTES", "BOSSMAN_RUNNER_EVENTS_MIN_DAYS"];
    for (const [n, s] of [["server", main.server], ["server-blue", bg["server-blue"]], ["server-green", bg["server-green"]]] as const) {
      for (const name of names) expect(s!.environment?.[name], `${n} ${name}`).toBe(`\${${name}:-}`);
    }
    const images = parse(readFileSync(path.join(root, "docker-compose.images.yml"), "utf8")).services as Record<string, { environment?: Record<string, string> }>;
    const specEnv = Object.values(images).map((s) => s.environment?.UPDATER_SPEC_ENV).find((v) => typeof v === "string");
    expect(specEnv, "docker-compose.images.yml UPDATER_SPEC_ENV").toBeDefined();
    for (const name of names) expect(specEnv!.split("\n").map((l) => l.trim())).toContain(`${name}=\${${name}:-}`);
  });

  // BOS-2098: Docker's default 10 s stop cuts the server's shutdown drain short (BOS-794); every server needs at least 60 s.
  it("the single server and both blue/green colours get at least 60 s to stop", () => {
    const main = services("docker-compose.yml") as Record<string, Service & { stop_grace_period?: string }>;
    const bg = services("deploy/truenas-bluegreen.yml") as typeof main;
    for (const [n, s] of [["server", main.server], ["server-blue", bg["server-blue"]], ["server-green", bg["server-green"]]] as const) {
      const m = /^(\d+)s$/.exec(String(s!.stop_grace_period));
      expect(m, `${n} stop_grace_period`).not.toBeNull();
      expect(Number(m![1]), n).toBeGreaterThanOrEqual(60);
    }
  });

  // BOS-4038: staging sits beside production on one host. Its server and database get a default limit and are not protected
  // ahead of production's runners; the launcher counts the limits in the host's total (BOS-4032).
  it("staging's server and database have a default limit and a kill preference between the runners and production's server", () => {
    const stg = services("deploy/staging.yml");
    const main = services("docker-compose.yml");
    const runner = parse(readFileSync(path.join(root, "docker-compose.yml"), "utf8"))["x-runner"];
    expect(String(stg.server!.mem_limit)).toBe("${BOSSMAN_SERVER_MEMORY:-3g}");
    expect(String(stg.db!.mem_limit)).toBe("${BOSSMAN_DB_MEMORY:-1g}");
    // No swap on top of the limit (the docs promise a restart, not a slowdown): memswap_limit follows mem_limit, as the runners' does.
    expect(String(stg.server!.memswap_limit)).toBe("${BOSSMAN_SERVER_MEMORY:-3g}");
    expect(String(stg.db!.memswap_limit)).toBe("${BOSSMAN_DB_MEMORY:-1g}");
    for (const [n, s] of [["server", stg.server], ["db", stg.db]] as const) {
      expect(s!.oom_score_adj, n).toBeGreaterThan(0);
      // Killed after the runners (the launcher remakes those) but long before production's protected server and database.
      expect(s!.oom_score_adj, n).toBeLessThan(runner.oom_score_adj);
      expect(s!.oom_score_adj, n).toBeGreaterThan(main[n]!.oom_score_adj!);
    }
  });

  it("tool servers are the first to be killed", () => {
    for (const [name, s] of Object.entries(services("deploy/tool-servers.yml"))) expect(s.oom_score_adj, name).toBeGreaterThan(0);
  });
});
