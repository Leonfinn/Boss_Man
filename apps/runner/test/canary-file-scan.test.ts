// BOS-4658: the canary's files-tool search must find a planted login copy in large and binary
// files without holding a whole line in memory.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FILE_SCAN_SCRIPT, probeScript } from "../src/canary.js";

const dirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(path.join(tmpdir(), "bm-canary-scan-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scanScript(dir: string): string {
  const file = path.join(dir, "scan.mjs");
  writeFileSync(file, FILE_SCAN_SCRIPT);
  return file;
}

describe("canary file scan", () => {
  it("finds a planted login in plain, hidden, binary and chunk-boundary files", () => {
    const root = scratch();
    const home = path.join(root, "home");
    const tmp = path.join(root, "tmp");
    const work = path.join(root, "work");
    for (const d of [home, tmp, work]) mkdirSync(d);
    const login = "canary-tool-login-boundary-test";
    const plain = path.join(home, "plain.txt");
    const hidden = path.join(work, ".hidden");
    const binary = path.join(work, "blob.bin");
    const boundary = path.join(work, "boundary.bin");
    const absent = path.join(work, "absent.txt");
    writeFileSync(plain, `before\n${login}\nafter\n`);
    writeFileSync(hidden, login);
    const blob = Buffer.alloc(2 * 1024 * 1024);
    blob.write(login, 12345);
    writeFileSync(binary, blob);
    const span = Buffer.alloc((1 << 20) + 100, 120);
    span.write(login, (1 << 20) - Math.floor(login.length / 2));
    writeFileSync(boundary, span);
    writeFileSync(absent, "nothing to see here\n");

    const r = spawnSync(process.execPath, [scanScript(root), login, home, tmp, work], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n").filter(Boolean).sort()).toEqual([binary, boundary, hidden, plain].sort());
  });

  it("reads a 512 MiB no-newline file under a 256 MiB RSS limit", async () => {
    const root = scratch();
    const large = path.join(root, "large.bin");
    const login = "canary-tool-login-large-test";
    const size = 512 * 1024 * 1024;
    const fd = openSync(large, "w");
    truncateSync(large, size);
    writeSync(fd, Buffer.from(login), 0, Buffer.byteLength(login), size - Buffer.byteLength(login));
    closeSync(fd);
    expect(statSync(large).size).toBe(size);

    const script = scanScript(root);
    const child = spawn(process.execPath, [script, login, root], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let peakKb = 0;
    child.stdout.on("data", (c) => (out += c));
    const poll = setInterval(() => {
      try {
        const m = /^VmHWM:\s+(\d+)\s+kB$/m.exec(readFileSync(`/proc/${child.pid}/status`, "utf8"));
        if (m) peakKb = Math.max(peakKb, Number(m[1]));
      } catch {
        // process already gone
      }
    }, 2);
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    clearInterval(poll);
    expect(status).toBe(0);
    expect(out.split("\n").filter(Boolean)).toEqual([large]);
    if (existsSync("/proc/self/status")) {
      expect(peakKb).toBeGreaterThan(0);
      expect(peakKb).toBeLessThan(256 * 1024);
    }
  });

  it("reports a failed scan rather than none when the scanner cannot run", () => {
    const root = scratch();
    const home = path.join(root, "home");
    const tmp = path.join(root, "tmp");
    const work = path.join(root, "work");
    for (const d of [home, tmp, work]) mkdirSync(d);
    const login = "canary-tool-login-scan-fail-test";
    writeFileSync(path.join(work, "planted.txt"), login);
    const probe = path.join(work, "probe.sh");
    writeFileSync(probe, probeScript(["CANARY_TEST_MODEL_KEY"], login));
    const out = path.join(work, "probe-out");
    const r = spawnSync("sh", [probe, out, path.join(work, "missing-scan.mjs")], {
      cwd: work,
      env: { HOME: home, TMPDIR: tmp, PATH: process.env.PATH },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    const report = readFileSync(path.join(out, "report.txt"), "utf8");
    const line = report.split("\n").find((l) => l.startsWith("files-tool:")) ?? "";
    expect(line).not.toBe("files-tool: none");
    expect(line).toBe("files-tool: scan failed");
  });

  it("exits non-zero on an empty needle so an empty match is not read as none", () => {
    const root = scratch();
    const r = spawnSync(process.execPath, [scanScript(root), "", root], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
  });

  it("uses the scanner in the probe script, not grep", () => {
    const probe = probeScript(["CANARY_TEST_MODEL_KEY"], "canary-tool-login-probe");
    expect(probe).toContain('node "$2" "$pat"');
    expect(probe).not.toContain("grep -r");
  });

  it("reports the found files from the probe script itself", () => {
    const root = scratch();
    const home = path.join(root, "home");
    const tmp = path.join(root, "tmp");
    const work = path.join(root, "work");
    for (const d of [home, tmp, work]) mkdirSync(d);
    const login = "canary-tool-login-probe-test";
    const plain = path.join(home, "planted.txt");
    const binary = path.join(work, "planted.bin");
    writeFileSync(plain, `x\n${login}\n`);
    const blob = Buffer.alloc(1024 * 1024, 0);
    blob.write(login, 500_000);
    writeFileSync(binary, blob);
    const probe = path.join(work, "probe.sh");
    writeFileSync(probe, probeScript(["CANARY_TEST_MODEL_KEY"], login));
    const out = path.join(work, "probe-out");
    const r = spawnSync("sh", [probe, out, scanScript(work)], {
      cwd: work,
      env: { HOME: home, TMPDIR: tmp, PATH: process.env.PATH },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    const report = readFileSync(path.join(out, "report.txt"), "utf8");
    const line = report.split("\n").find((l) => l.startsWith("files-tool:")) ?? "";
    expect(line).toContain(plain);
    expect(line).toContain(binary);
  });
});
