// The hand-started compose stack (DR-050, BOS-972): the claude-pack installer must be a real service under
// `services:`, not a key inside the `x-runner` anchor. A service can only depend on another real service, so a
// runner-app-co that depends on an anchor key makes `docker compose up` reject the whole file (Dougal).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

type Compose = {
  services?: Record<string, { depends_on?: Record<string, unknown> | string[]; volumes?: string[]; profiles?: string[] }>;
  "x-runner"?: unknown;
};

function readCompose(): Compose {
  return parse(readFileSync(path.join(root, "docker-compose.yml"), "utf8"), { merge: true }) as Compose;
}

describe("docker-compose.yml", () => {
  it("declares claude-pack as a real service under services:", () => {
    const compose = readCompose();
    expect(compose.services).toBeDefined();
    expect(compose.services?.["claude-pack"]).toBeDefined();
    expect(compose.services?.["claude-pack"]).toMatchObject({ restart: "no" });
    expect(compose.services?.["claude-pack"]?.profiles).toContain("runners");
  });

  it("runner-app-co depends on the claude-pack service and waits for it to finish", () => {
    const compose = readCompose();
    const runner = compose.services?.["runner-app-co"];
    expect(runner).toBeDefined();
    expect(runner?.depends_on).toMatchObject({ "claude-pack": { condition: "service_completed_successfully" } });
    expect(compose.services?.["claude-pack"]).toBeDefined();
  });

  it("the runner mounts the pack volume read-only and the installer mounts it writable", () => {
    const compose = readCompose();
    expect(compose.services?.["runner-app-co"]?.volumes).toContain("claude-pack:/opt/bossman-claude:ro");
    expect(compose.services?.["claude-pack"]?.volumes).toContain("claude-pack:/opt/bossman-claude");
  });

  it("claude-pack is not a leftover key inside the x-runner anchor", () => {
    const compose = readCompose();
    const anchor = compose["x-runner"] as Record<string, unknown> | undefined;
    expect(anchor).toBeDefined();
    expect(anchor?.["claude-pack"]).toBeUndefined();
  });
});

// BOS-3938: one line in the settings file gives pnpm back its own choice, on every way a runner is made.
describe("BOSSMAN_PACKAGE_IMPORT_METHOD", () => {
  const value = "${BOSSMAN_PACKAGE_IMPORT_METHOD:-}";
  const read = (file: string) =>
    parse(readFileSync(path.join(root, file), "utf8"), { merge: true }) as { services: Record<string, { environment?: Record<string, string> }> };

  it("reaches the launcher and the runner compose starts itself", () => {
    const { services } = read("docker-compose.yml");
    expect(services.launcher?.environment).toMatchObject({ BOSSMAN_PACKAGE_IMPORT_METHOD: value });
    expect(services["runner-app-co"]?.environment).toMatchObject({ npm_config_package_import_method: value });
  });

  it("reaches the launcher the updater makes on an install from images", () => {
    const lines = Object.values(read("docker-compose.images.yml").services).flatMap((s) => (s.environment?.UPDATER_LAUNCHER_ENV ?? "").split("\n").map((l) => l.trim()));
    expect(lines).toContain(`BOSSMAN_PACKAGE_IMPORT_METHOD=${value}`);
  });
});

// BOS-4808: the images proxy switches versions by DNS alias (server-live), so pooled upstream keep-alive
// connections would keep hitting the old standby during the 15-minute watch. Both :3100 and :3101 must set
// `transport http { keepalive off }`.
describe("docker-compose.images.yml proxy keepalive (BOS-4808)", () => {
  it("disables upstream HTTP keep-alive in both the app (:3100) and portal (:3101) reverse_proxy blocks", () => {
    const compose = parse(readFileSync(path.join(root, "docker-compose.images.yml"), "utf8"), { merge: true }) as {
      services?: { proxy?: { command?: string[] | string } };
    };
    const cmd = compose.services?.proxy?.command;
    const script = Array.isArray(cmd) ? cmd.join("\n") : (cmd ?? "");
    const match = /cat > \/tmp\/Caddyfile <<'CADDY'\n([\s\S]*?)\nCADDY/.exec(script);
    expect(match).not.toBeNull();
    const caddyfile = match![1]!;

    for (const target of ["server-live:3100", "server-live:3101"]) {
      const start = caddyfile.indexOf(`reverse_proxy ${target} {`);
      expect(start, `missing reverse_proxy block for ${target}`).toBeGreaterThan(-1);
      // Walk brace depth to isolate just this reverse_proxy block.
      let depth = 0;
      let end = -1;
      for (let i = caddyfile.indexOf("{", start); i < caddyfile.length; i++) {
        if (caddyfile[i] === "{") depth++;
        else if (caddyfile[i] === "}") {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      expect(end, `unclosed reverse_proxy block for ${target}`).toBeGreaterThan(start);
      const block = caddyfile.slice(start, end);
      expect(block, `${target} must disable upstream keepalive`).toMatch(/transport\s+http\s*\{[^}]*\bkeepalive\s+off\b[^}]*\}/);
    }
  });
});
