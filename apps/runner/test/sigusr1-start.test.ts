// BOS-4628: the runner's own Node process (and the Claude pack installer, canary and fence probe) starts as
// one Node process with --disable-sigusr1 --import tsx and ignores SIGUSR1 without opening Node's debugger
// or exiting. Also exercises scripts/image-tests.sh's sigusr1_watch detection against real signalled Nodes.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RUNNER_NODE_FLAGS } from "../src/program-launch.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const runnerDir = path.resolve(here, "..");
const repoRoot = path.resolve(runnerDir, "../..");
const fixtureRel = "test/fixtures/sigusr1-entry.ts";
const started: ChildProcess[] = [];

/** Kills the whole process group of a detached child (so tsx's inner Node never leaks). */
function killProcessGroup(c: ChildProcess): void {
  if (c.pid) {
    try {
      process.kill(-c.pid, "SIGKILL");
      return;
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  if (c.exitCode === null && c.signalCode === null) {
    try {
      c.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
}

afterEach(async () => {
  const list = started.splice(0);
  for (const c of list) killProcessGroup(c);
  await Promise.all(
    list.map((c) =>
      c.exitCode !== null || c.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 2_000);
            c.once("exit", () => {
              clearTimeout(t);
              resolve();
            });
          }),
    ),
  );
});

/** Reads the top-level exec-form JSON CMD array from apps/runner/Dockerfile (ignoring indented HEALTHCHECK CMD). */
function readDockerfileCmd(): string[] {
  const df = readFileSync(path.join(runnerDir, "Dockerfile"), "utf8");
  const lines = df.split("\n").filter((l) => l.startsWith("CMD "));
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!.trim().slice("CMD ".length)) as string[];
}

/** Spawns a runner command from apps/runner (the image's WORKDIR) in its own process group. */
function spawnEntry(bin: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const child = spawn(bin, args, { cwd: runnerDir, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  started.push(child);
  let stdout = "";
  let stderr = "";
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const fn of waiters.splice(0)) fn();
  };
  child.stdout!.on("data", (chunk) => {
    stdout += String(chunk);
    notify();
  });
  child.stderr!.on("data", (chunk) => {
    stderr += String(chunk);
    notify();
  });
  child.on("exit", notify);

  const waitUntil = async (pred: () => boolean, label: string, timeoutMs = 15_000) => {
    if (pred()) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timed out waiting for ${label}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      const check = () => {
        if (pred()) {
          clearTimeout(timer);
          resolve();
        } else {
          waiters.push(check);
        }
      };
      waiters.push(check);
    });
  };

  return { child, stdout: () => stdout, stderr: () => stderr, waitUntil };
}

describe("runner entry points start with --disable-sigusr1 and ignore SIGUSR1 (BOS-4628)", () => {
  it("Dockerfile CMD ignores SIGUSR1 without opening a debugger and keeps running; today's tsx CLI command opens a debugger", async () => {
    // Control: today's old Dockerfile CMD was ["node_modules/.bin/tsx", "src/main.ts"]. Even when the entry
    // imports sigusr1.ts, the tsx CLI wrapper is a second Node without --disable-sigusr1 and opens a debugger.
    // --inspect-port=0 takes any free port so parallel runs never collide on 9229; how long it took on this
    // machine sets the watch window for the protected Dockerfile CMD run below (baseline, not a fixed guess).
    const controlEnv = { ...process.env, NODE_OPTIONS: "--inspect-port=0" };
    const control = spawnEntry(path.join(runnerDir, "node_modules/.bin/tsx"), [fixtureRel], controlEnv);
    await control.waitUntil(() => control.stdout().includes("ready\n"), "control ready line");
    const t0 = Date.now();
    process.kill(control.child.pid!, "SIGUSR1");
    await control.waitUntil(() => /Debugger listening/.test(control.stderr()), "control Debugger listening line");
    expect(control.stderr()).toMatch(/Debugger listening/);
    const baseline = Date.now() - t0;
    killProcessGroup(control.child);

    // Protected: the current Dockerfile CMD (["node", "--disable-sigusr1", "--import", "tsx", "src/main.ts"]),
    // pointed at the same fixture entry. (The exact CMD array is pinned by the next test so this one always
    // executes whatever CMD the Dockerfile carries and proves SIGUSR1 opens no debugger on it.)
    const cmd = readDockerfileCmd();
    const bin = cmd[0] === "node" ? "node" : path.join(runnerDir, cmd[0]!);
    const args = cmd[0] === "node" ? ["--inspect-port=0", ...cmd.slice(1, -1), fixtureRel] : [...cmd.slice(1, -1), fixtureRel];
    const env = cmd[0] === "node" ? process.env : controlEnv;
    const p = spawnEntry(bin, args, env);
    await p.waitUntil(() => p.stdout().includes("ready\n"), "protected ready line");

    process.kill(p.child.pid!, "SIGUSR1");
    // Watch for 5x the control's debugger-open time (at least 500 ms), failing fast if a debugger opens or it exits.
    for (const deadline = Date.now() + Math.max(500, 5 * baseline); p.child.exitCode === null && p.child.signalCode === null && !/Debugger listening/.test(p.stderr()) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 20));

    // Process still answers work on stdin, never opened Node's debugger, and stays running.
    p.child.stdin!.write("ping\n");
    await p.waitUntil(() => p.stdout().includes("pong\n"), "pong reply after SIGUSR1");
    expect(p.stderr()).not.toMatch(/Debugger listening/);
    expect(p.child.exitCode).toBeNull();
    expect(p.child.signalCode).toBeNull();
  });

  it("every runner entry point carries RUNNER_NODE_FLAGS (never NODE_OPTIONS) and imports sigusr1.ts first", () => {
    const flagsStr = RUNNER_NODE_FLAGS.join(" ");
    const flagsJson = JSON.stringify(["node", ...RUNNER_NODE_FLAGS]);
    const prefix = flagsJson.slice(0, -1); // `["node","--disable-sigusr1","--import","tsx"`

    const df = readFileSync(path.join(runnerDir, "Dockerfile"), "utf8");
    expect(readDockerfileCmd()).toEqual(["node", ...RUNNER_NODE_FLAGS, "src/main.ts"]);
    expect(df).toContain(`node ${flagsStr} src/canary-main.ts`);
    expect(df).not.toMatch(/NODE_OPTIONS.*--disable-sigusr1/);

    const launcherPack = readFileSync(path.join(repoRoot, "apps/launcher/src/claude-pack.ts"), "utf8");
    expect(launcherPack.replace(/\s+/g, "")).toContain(`Cmd:${prefix},"src/claude-pack-main.ts"]`);

    const updaterPack = readFileSync(path.join(repoRoot, "apps/updater/src/pack.ts"), "utf8");
    expect(updaterPack.replace(/\s+/g, "")).toContain(`Cmd:${prefix},"src/claude-pack-main.ts"]`);

    const compose = readFileSync(path.join(repoRoot, "docker-compose.yml"), "utf8");
    expect(compose).toContain(`node ${flagsStr} src/claude-pack-main.ts || echo`);

    const updateRunner = readFileSync(path.join(repoRoot, "scripts/update-runner.sh"), "utf8");
    expect(updateRunner).toContain(`node ${flagsStr} src/canary-main.ts`);

    const imageTests = readFileSync(path.join(repoRoot, "scripts/image-tests.sh"), "utf8");
    expect(imageTests).toContain(`node ${flagsStr} src/canary-main.ts`);
    expect(imageTests).toContain(`node ${flagsStr} src/fence-probe-main.ts`);
    expect(imageTests).toContain(`docker exec "$c" bash -c 'kill -USR1 "$1"' _ "$pid"`);
    expect(imageTests).toContain(`docker exec "$c" bash -c 'kill -0 "$1"' _ "$pid"`);
    expect(imageTests).not.toMatch(/docker exec "\$c" kill\b/);

    for (const file of ["src/main.ts", "src/claude-pack-main.ts", "src/canary-main.ts", "src/fence-probe-main.ts"]) {
      const src = readFileSync(path.join(runnerDir, file), "utf8");
      const firstImport = src.split("\n").find((l) => l.trimStart().startsWith("import "));
      expect(firstImport, `${file} first import`).toBe('import "./sigusr1.js";');
    }
    const mainSrc = readFileSync(path.join(runnerDir, "src/main.ts"), "utf8");
    expect(mainSrc.indexOf('import "./sigusr1.js";')).toBeLessThan(mainSrc.indexOf('BOSSMAN_ROLE === "check-worker"'));
  });

  it("scripts/image-tests.sh sigusr1_watch passes on a protected Node and fails when SIGUSR1 opens a debugger or stops the process", () => {
    const work = mkdtempSync(path.join(tmpdir(), "bm-sigusr1-watch-"));
    try {
      const imageTestsPath = path.join(repoRoot, "scripts/image-tests.sh");
      const runWatch = (cmd: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
        const logFile = path.join(work, `log-${Math.random().toString(36).slice(2)}.txt`);
        const kerr = path.join(work, `kerr-${Math.random().toString(36).slice(2)}.txt`);
        const script = [
          "set -euo pipefail",
          "set -m",
          'source "$1"',
          'log="$2"; kerr="$3"; shift 3',
          ': >"$log"',
          '"$@" >"$log" 2>&1 &',
          "pid=$!",
          'cleanup_p() { set +m; kill -KILL -- -"$pid" 2>"$kerr" || kill -KILL "$pid" 2>"$kerr" || true; wait "$pid" 2>"$kerr" || true; }',
          "trap cleanup_p EXIT",
          "i=0",
          'while ((i++ < 150)); do grep -qF ready "$log" && break; sleep 0.1; done',
          'grep -qF ready "$log" || { echo "never ready"; exit 2; }',
          'kill -USR1 "$pid"',
          'logs_fn() { cat "$log"; }',
          'alive_fn() { local st; st="$(awk \'/^State:/ { print $2 }\' "/proc/$pid/status" 2>"$kerr" || true)"; [[ -n "$st" && "$st" != Z && "$st" != X ]]; }',
          "sigusr1_watch logs_fn alive_fn 10",
        ].join("\n");
        return spawnSync("bash", ["-c", script, "_", imageTestsPath, logFile, kerr, ...cmd], {
          cwd: runnerDir,
          env: { ...process.env, ...extraEnv },
          encoding: "utf8",
        });
      };

      // Protected: Dockerfile CMD flags keep SIGUSR1 from opening a debugger or stopping Node.
      const pass = runWatch(["node", "--inspect-port=0", ...RUNNER_NODE_FLAGS, fixtureRel]);
      expect({ status: pass.status, stderr: pass.stderr }).toEqual({ status: 0, stderr: "" });

      // Control 1: today's tsx CLI opens Node's debugger on SIGUSR1 and sigusr1_watch catches it.
      const openedTsx = runWatch([path.join(runnerDir, "node_modules/.bin/tsx"), fixtureRel], { NODE_OPTIONS: "--inspect-port=0" });
      expect(openedTsx.status).toBe(1);
      expect(openedTsx.stderr).toContain("SIGUSR1 opened Node's debugger:");
      expect(openedTsx.stderr).toContain("Debugger listening");

      // Control 2: plain Node without --disable-sigusr1 opens Node's debugger and sigusr1_watch catches it.
      const openedNode = runWatch(["node", "--inspect-port=0", "-e", 'process.stdout.write("ready\\n"); setInterval(() => {}, 60_000);']);
      expect(openedNode.status).toBe(1);
      expect(openedNode.stderr).toContain("SIGUSR1 opened Node's debugger:");
      expect(openedNode.stderr).toContain("Debugger listening");

      // Control 3: a process that exits on SIGUSR1 is caught by sigusr1_watch.
      const stopped = runWatch(["node", "--inspect-port=0", "-e", 'process.on("SIGUSR1", () => process.exit(1)); process.stdout.write("ready\\n"); setInterval(() => {}, 60_000);']);
      expect(stopped.status).toBe(1);
      expect(stopped.stderr).toContain("SIGUSR1 stopped the process");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("test_sigusr1 in-container bash commands work with only plain-image coreutils (no procps kill/ps on PATH)", async () => {
    const imageTests = readFileSync(path.join(repoRoot, "scripts/image-tests.sh"), "utf8");
    const fnBody = imageTests.match(/^test_sigusr1\(\) \{[\s\S]*?^\}/m)?.[0];
    expect(fnBody).toBeDefined();
    const execCount = fnBody!.match(/docker exec "\$c"/g)?.length ?? 0;
    const snippets = [...fnBody!.matchAll(/docker exec "\$c" bash -c '([^']+)'/g)].map((m) => m[1]!);
    expect(execCount).toBe(4);
    expect(snippets).toHaveLength(execCount);

    const work = mkdtempSync(path.join(tmpdir(), "bm-sigusr1-plain-"));
    try {
      const minBin = path.join(work, "bin");
      mkdirSync(minBin);
      const resolveBin = (name: string) => {
        const p = ["/usr/bin/" + name, "/bin/" + name].find((c) => existsSync(c));
        if (!p) throw new Error(`missing ${name}`);
        return p;
      };
      symlinkSync(resolveBin("cat"), path.join(minBin, "cat"));
      symlinkSync(resolveBin("tr"), path.join(minBin, "tr"));

      const marker = `plain-image-${Math.random().toString(36).slice(2)}`;
      const p = spawnEntry("node", ["--inspect-port=0", ...RUNNER_NODE_FLAGS, fixtureRel, marker]);
      await p.waitUntil(() => p.stdout().includes("ready\n"), "plain-image ready line");

      const bashBin = resolveBin("bash");
      const plainEnv = { PATH: minBin };
      const runInPlain = (script: string, args: string[] = []) =>
        spawnSync(bashBin, ["-c", script, "_", ...args], { env: plainEnv, encoding: "utf8" });

      // Confirm kill is strictly the bash builtin (no external kill binary on PATH).
      const killType = runInPlain("type -t kill; ! type -P kill");
      expect(killType.status).toBe(0);
      expect(killType.stdout.trim()).toBe("builtin");

      // Execute all four verbatim docker-exec snippets from test_sigusr1 against the running Node.
      const discover = runInPlain(snippets[0]!.replace("src/main.ts", marker));
      expect(discover.status).toBe(0);
      expect(discover.stdout.trim()).toBe(String(p.child.pid));

      const cmdline = runInPlain(snippets[1]!, [String(p.child.pid)]);
      expect(cmdline.status).toBe(0);
      expect(` ${cmdline.stdout} `).toContain(" --disable-sigusr1 ");

      const sendSig = runInPlain(snippets[2]!, [String(p.child.pid)]);
      expect(sendSig.status).toBe(0);

      p.child.stdin!.write("ping\n");
      await p.waitUntil(() => p.stdout().includes("pong\n"), "pong after plain-image SIGUSR1");
      expect(p.stderr()).not.toMatch(/Debugger listening/);

      const alive = runInPlain(snippets[3]!, [String(p.child.pid)]);
      expect(alive.status).toBe(0);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
