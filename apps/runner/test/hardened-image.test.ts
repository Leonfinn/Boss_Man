// BOS-4449: the runner image puts the agent programs where no command can read or change them, and the runner starts them
// from exactly there. This file reads the Dockerfile only (a check has no Docker daemon); scripts/image-tests.sh `hardened`
// proves the built image for real on each architecture in CI's images job.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { realProc } from "../src/program-check.js";
import { CODEX_PROGRAM, HARDENED_ENV, HARDENED_ROOT, OPENCODE_PROGRAM, PRIVATE_NODE } from "../src/program-launch.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dockerfile = readFileSync(path.join(here, "..", "Dockerfile"), "utf8");
/** The Dockerfile's instructions, continuation lines joined, comments dropped. */
const steps = dockerfile
  .replace(/\\\n/g, " ")
  .split("\n")
  .filter((l) => l.trim() && !l.trim().startsWith("#"));
const indexOf = (re: RegExp) => steps.findIndex((s) => re.test(s));

describe("the runner image's hardened agent programs (BOS-4449)", () => {
  it("installs the private Node and OpenCode at the paths the runner starts them from, execute-only, in the step that installs them", () => {
    const step = steps.find((s) => s.includes("node-private"))!;
    expect(step).toMatch(/^RUN /);
    expect(step).toContain(`install -o root -g root -m 0111 /usr/local/bin/node "$h/node-private/node"`);
    expect(`/usr/local/lib/bossman/node-private/node`).toBe(PRIVATE_NODE);
    expect(step).toContain(`install -o root -g root -m 0111 "$(readlink -f /bin/sh)" "$h/sh-private/sh"`);
    expect(step).toContain(`oc="$h/opencode/lib/node_modules/opencode-ai/bin/opencode.exe"`);
    expect(`${HARDENED_ROOT}/opencode/lib/node_modules/opencode-ai/bin/opencode.exe`).toBe(OPENCODE_PROGRAM);
    expect(step).toContain(`chmod 0111 "$oc"`);
    // Only with WITH_HARNESS=1; a check worker asserts it has none of it.
    expect(step).toMatch(/if \[ "\$WITH_HARNESS" = 1 \]; then .*node-private.*sh-private.*opencode-ai.* else .*! test -e "\$h\/sh-private" && ! test -e "\$h\/node-private"; fi/);
  });

  it("rewrites OpenCode's strip-env-shell.sh in place onto the execute-only shell in hardened images and leaves /bin/sh on workers (BOS-5032)", () => {
    const step = steps.find((s) => s.includes("strip-env-shell.sh"))!;
    expect(step).toMatch(/^RUN /);
    expect(step).toContain(`src=apps/runner/src/fence/strip-env-shell.sh;`);
    expect(step).toContain(`{ printf '#!%s\\n' "$h/sh-private/sh"; tail -n +2 "$src"; } > "$src.tmp";`);
    expect(step).toContain(`chown root:root "$src"; chmod 0755 "$src";`);
    expect(step).toContain(`else test "$(head -n 1 "$src")" = '#!/bin/sh'; fi`);
    const user = indexOf(/^USER node$/);
    expect(user).toBeGreaterThan(indexOf(/strip-env-shell\.sh/));
  });

  // BOS-5032: OpenCode's strip-env-shell.sh ran on readable /bin/sh, so /proc/<pid>/environ stayed readable with
  // OPENCODE_CONFIG_CONTENT until `exec "$real"`, causing intermittent canary noProcessShowsLogin failures. Running the
  // wrapper on an execute-only copy of /bin/sh keeps /proc/<pid>/environ refused for its entire pre-exec lifetime.
  it("a shell wrapper started through an execute-only sh refuses /proc environ while holding a login, unlike readable /bin/sh (BOS-5032)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bm-sh-xo-"));
    const shXo = path.join(dir, "sh-private");
    copyFileSync(realpathSync("/bin/sh"), shXo);
    chmodSync(shXo, 0o111);
    const body = 'printf "ready\\n"\nread _hold\n';
    const xoWrapper = path.join(dir, "strip-xo.sh");
    const plainWrapper = path.join(dir, "strip-plain.sh");
    writeFileSync(xoWrapper, `#!${shXo}\n${body}`, { mode: 0o755 });
    writeFileSync(plainWrapper, `#!/bin/sh\n${body}`, { mode: 0o755 });
    const startReady = async (script: string) => {
      const c = spawn(script, [], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OPENCODE_CONFIG_CONTENT: '{"dummy":"secret"}' }, stdio: ["pipe", "pipe", "pipe"] });
      await new Promise<void>((resolve, reject) => {
        c.stdout!.once("data", () => resolve());
        c.once("exit", (code) => reject(new Error(`${script} exited early (${code})`)));
      });
      return c;
    };
    const xo = await startReady(xoWrapper);
    const plain = await startReady(plainWrapper);
    try {
      expect(realProc.environ(xo.pid!)).toEqual({ state: "refused" });
      expect(realProc.environ(plain.pid!)).toMatchObject({ state: "readable", names: expect.arrayContaining(["OPENCODE_CONFIG_CONTENT"]) });
    } finally {
      xo.stdin!.end();
      plain.stdin!.end();
      xo.kill("SIGKILL");
      plain.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never sets a program's mode in a later step (that would store the 125 to 289 MB files twice)", () => {
    const chmods = steps.filter((s) => /^RUN /.test(s) && /chmod[^;]*0111/.test(s));
    expect(chmods).toHaveLength(2);
    expect(chmods[0]).toContain("npm install -g --prefix");
    expect(chmods[1]).toContain("pnpm install --frozen-lockfile");
  });

  it("makes Codex's programs execute-only for both architectures and fails the build when none match", () => {
    const step = steps.find((s) => s.includes("pnpm install --frozen-lockfile"))!;
    expect(step).toContain("amd64) t=x86_64-unknown-linux-musl;; arm64) t=aarch64-unknown-linux-musl;;");
    expect(step).toContain('vendor/"$t"/bin/*');
    expect(step).toContain(`cx="$(find node_modules/.pnpm -path "*/@openai/codex/vendor/$t/bin/codex" -perm 0111)"`);
    expect(step).toMatch(/test -n "\$cx" \|\| \{ [^}]* exit 1; \}/);
    // Exactly one, linked (root's, in the root-owned folder) where the runner points codex-acp at it (CODEX_PATH).
    expect(step).toMatch(/test "\$\(printf '%s\\n' "\$cx" \| wc -l\)" = 1 \|\| \{ [^}]* exit 1; \}/);
    expect(step).toContain(`ln -s "$PWD/$cx" ${CODEX_PROGRAM};`);
    // The runner's install is root's: a file another user owns fails the build.
    expect(step).toMatch(/find \. -xdev ! -user root/);
  });

  it("installs the runner root-owned under the root-owned folder, and only then becomes the runner's user", () => {
    expect(steps).toContain("WORKDIR /usr/local/lib/bossman/app");
    expect(steps).toContain("WORKDIR /usr/local/lib/bossman/app/apps/runner");
    expect(dockerfile).not.toMatch(/--chown=node/);
    expect(dockerfile).not.toContain("/home/node/app");
    const user = indexOf(/^USER node$/);
    expect(steps.filter((s) => /^USER /.test(s))).toEqual(["USER node"]);
    expect(user).toBeGreaterThan(indexOf(/pnpm install --frozen-lockfile/));
    expect(user).toBeGreaterThan(indexOf(/node-private/));
    expect(user).toBeGreaterThan(indexOf(/^COPY apps\/runner\/src /));
  });

  it("tells the runner it is hardened only when it was built with the harnesses", () => {
    expect(steps).toContain(`ENV ${HARDENED_ENV}=\${WITH_HARNESS}`);
  });

  it("the runner never sets a mode on a program at start: only the pack installer does, on the pack it writes", () => {
    const src = path.join(here, "..", "src");
    const withChmod = readdirSync(src)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => /\bchmodSync\([^)]*(EXECUTE_ONLY|0o111)/.test(readFileSync(path.join(src, f), "utf8")));
    expect(withChmod).toEqual(["claude-pack.ts"]);
  });

  // The image check prints the largest layers last, under `set -euo pipefail`. With `sort | head -8` it ended at random with 141
  // and no reason (Dougal, 1 to 2 runs in 100). More layers than a pipe holds (64 KB) make that certain, so this isn't a race.
  it("the image check's size report prints the 8 largest layers and never ends the script", () => {
    const script = readFileSync(path.join(here, "..", "..", "..", "scripts", "image-tests.sh"), "utf8");
    const report = script.split("\n").filter((l) => l.trim().startsWith("docker history "));
    expect(report).toHaveLength(1);
    const docker = `docker() { seq 3000 | awk '{ printf "%dMB\\tRUN step %d %0200d\\n", $1, $1, 0 }'; }`;
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nRUNNER_IMAGE=x\n${docker}\n${report[0]}\necho finished`], { encoding: "utf8" });
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines.map((l) => l.trim().split("\t")[0])).toEqual([3000, 2999, 2998, 2997, 2996, 2995, 2994, 2993].map((n) => `${n}MB`).concat("finished"));
    expect(Math.max(...lines.map((l) => l.length))).toBe(164); // 4 spaces, then the layer cut to 160
  });

  // BOS-5032: when sessions.codex passes and a later session fails, canary-main.ts's single JSON line is truncated in CI logs
  // before reaching the failure; canary_failure_summary extracts every failing section and its names-only report.
  it("image-tests.sh canary_failure_summary names failing sessions after a passing Codex session (BOS-5032)", () => {
    const scriptPath = path.join(here, "..", "..", "..", "scripts", "image-tests.sh");
    const payload = JSON.stringify({
      ok: false,
      managedPolicies: { ok: true, errors: [] },
      sessions: {
        codex: { ok: true, detail: "all checks passed", report: ["processes: 2 refused"] },
        opencode: { ok: false, detail: "failed: noProcessShowsLogin", report: ["readable with a login name: 42(strip-env-shell):OPENCODE_CONFIG_CONTENT"] },
      },
      fenceOff: {
        codex: { ok: true, detail: "all checks passed", report: [] },
        opencode: { ok: false, detail: "failed: projectProcessesSeen", report: ["process names seen: opencode.exe"] },
      },
      addons: { ok: true, failures: [] },
    });
    const r = spawnSync("bash", ["-c", `set -euo pipefail; source "$1"; canary_failure_summary "$2"`, "_", scriptPath, payload], { encoding: "utf8" });
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
    expect(r.stdout.trim()).toContain("sessions.opencode: failed: noProcessShowsLogin");
    expect(r.stdout.trim()).toContain("42(strip-env-shell):OPENCODE_CONFIG_CONTENT");
    expect(r.stdout.trim()).toContain("fenceOff.opencode: failed: projectProcessesSeen");
    expect(r.stdout.trim()).not.toContain("sessions.codex");
  });
});
