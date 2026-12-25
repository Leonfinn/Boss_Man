import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

// BOS-2161: Docker keeps container logs forever by default. Every running service must carry the capped `logging:` block.
const parse = (text: string) => parseYaml(text, { merge: true, logLevel: "error" });
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
type Service = { logging?: { driver?: string; options?: Record<string, string> } };
const services = (file: string): Record<string, Service> => parse(readFileSync(path.join(root, file), "utf8")).services;
// Build-only service that never runs.
const NOT_RUN = new Set(["netguard"]);
// Overlays that only adjust a service the base file already defines inherit its logging.
const ALL = ["docker-compose.yml", "deploy/truenas-bluegreen.yml", "deploy/tool-servers.yml", "deploy/penpot.yml", "deploy/ntfy.yml", "deploy/ntfy-bluegreen.yml", "deploy/tailscale.yml", "deploy/tailscale-bluegreen.yml", "deploy/cloudflared.yml", "deploy/check-worker/compose.yaml"];

describe("compose log caps", () => {
  for (const file of ALL) {
    it(`${file}: every service caps its log`, () => {
      const missing = Object.entries(services(file))
        .filter(([name, s]) => !NOT_RUN.has(name) && !s.logging?.options?.["max-size"])
        .map(([name]) => name);
      const base = file === "docker-compose.yml" ? {} : services("docker-compose.yml");
      const inherited = Object.keys(base).filter((n) => base[n]!.logging?.options?.["max-size"]);
      expect(missing.filter((n) => !inherited.includes(n)), `no log cap in ${file}`).toEqual([]);
    });
  }

  // BOS-4100: the packaged (image) install files stand alone, so nothing is inherited from docker-compose.yml: every service in each
  // carries its own cap, at most 3 files of 10 MB with the defaults (30 MB a container).
  for (const file of ["docker-compose.images.yml", "docker-compose.ntfy.images.yml", "docker-compose.cloudflared.images.yml"]) {
    it(`${file}: every service caps its log on its own, 30 MB at most by default`, () => {
      const all = services(file);
      expect(Object.keys(all).length, `no services found in ${file}`).toBeGreaterThan(0);
      const missing = Object.entries(all).filter(([, s]) => s.logging?.driver !== "json-file" || !s.logging.options?.["max-size"] || !s.logging.options["max-file"]).map(([n]) => n);
      expect(missing, `no log cap in ${file}`).toEqual([]);
      for (const [n, s] of Object.entries(all)) {
        expect(s.logging!.options!["max-size"], n).toBe("${BOSSMAN_LOG_MAX_SIZE:-10m}");
        expect(s.logging!.options!["max-file"], n).toBe("${BOSSMAN_LOG_MAX_FILE:-3}");
      }
    });
  }

  it("BOS-4126: every service in docker-compose.images.yml carries the com.bossman.install label so the updater can inspect its log cap", () => {
    const all = parse(readFileSync(path.join(root, "docker-compose.images.yml"), "utf8")).services as Record<
      string,
      { labels?: Record<string, string> }
    >;
    for (const name of ["setup", "db", "backup", "proxy", "updater"]) {
      expect(all[name]?.labels?.["com.bossman.install"], name).toBe("${COMPOSE_PROJECT_NAME:-boss-man}");
    }
  });

  it("the cap is json-file with a size and a file count the owner can change from .env", () => {
    const main = services("docker-compose.yml");
    for (const n of ["db", "server", "launcher", "claude-pack"]) {
      expect(main[n]!.logging?.driver, n).toBe("json-file");
      expect(main[n]!.logging?.options?.["max-size"], n).toContain("BOSSMAN_LOG_MAX_SIZE");
      expect(main[n]!.logging?.options?.["max-file"], n).toContain("BOSSMAN_LOG_MAX_FILE");
    }
    expect(main["runner-app-co"]!.logging?.driver).toBe("json-file");
  });
});
