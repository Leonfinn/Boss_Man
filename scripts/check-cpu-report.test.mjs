import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cgroupCpuSeconds, childCpuSeconds, cpuPressure, reportLine, startText } from "./check-cpu-report.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-cpu-report.mjs");

// files: path -> contents; anything else reads as missing. Paths are joined under made-up folders, never the real /sys or /proc.
const fs = (files) => (p) => files[p];
// A /proc/<pid>/stat line: field 14 utime, 15 stime, 16 cutime, 17 cstime (ticks of 1/100 s). The command name may hold spaces and ")".
const stat = (cutime, cstime) => `4242 (check all) (x) S 1 4242 4242 0 -1 4194304 100 0 0 0 5 6 ${cutime} ${cstime} 20 0 1 0 100 1000000 500 18446744073709551615`;

const files = (over = {}) => ({
  "/cg/cpu.stat": "usage_usec 100000000\nuser_usec 80000000\nsystem_usec 20000000\n",
  "/cg/cpu.pressure": "some avg10=40.00 avg60=23.40 avg300=18.20 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
  "/proc/4242/stat": stat(1000, 500),
  "/proc/loadavg": "21.50 20.00 19.00 3/900 1234\n",
  ...over,
});

test("reads the container's CPU counter (v2, then the v1 files) and a check's waited-for children", () => {
  assert.equal(cgroupCpuSeconds("/cg", fs(files())), 100);
  assert.equal(cgroupCpuSeconds("/cg", fs({ "/cg/cpuacct/cpuacct.usage": "2500000000\n" })), 2.5);
  assert.equal(cgroupCpuSeconds("/cg", fs({})), undefined);
  assert.equal(childCpuSeconds(4242, "/proc", fs(files())), 15); // (1000 + 500) ticks / 100
  assert.equal(childCpuSeconds(4242, "/proc", fs({})), undefined);
  assert.deepEqual(cpuPressure("/cg", "/proc", fs(files())), { m1: 23.4, m5: 18.2 });
  // No cgroup file: the machine-wide one is used.
  assert.deepEqual(cpuPressure("/cg", "/proc", fs({ "/proc/pressure/cpu": "some avg10=1.00 avg60=2.00 avg300=3.00 total=1\n" })), { m1: 2, m5: 3 });
  assert.deepEqual(cpuPressure("/cg", "/proc", fs({})), { m1: undefined, m5: undefined });
});

test("the line says what this check used, what the rest of the container used, the waiting and the load", () => {
  const before = fs(files({ "/cg/cpu.stat": "usage_usec 40000000\n", "/proc/4242/stat": stat(0, 0) }));
  const start = startText(4242, 1_000_000, "/cg", "/proc", before);
  assert.equal(start, "1000000 40 0");
  // 600 s later: the container used 60 CPU-s more (100 - 40); the check's children used 15 of them.
  const line = reportLine({ start, pid: 4242, now: 1_000_000 + 600_000, env: { BOSSMAN_CHECK_THREADS: "4" }, cores: 12, dir: "/cg", procDir: "/proc", readFile: fs(files()) });
  assert.equal(line, "check-all: cpu: this check used 15 CPU-s in 10 min (0 cores on average, thread budget 4); the rest of this container (agent sessions, other checks) used 45 CPU-s (0.1 cores); tasks here waited for a CPU 23% of the last minute (18% of the last 5); machine load 21.5 on 12 cores");
});

test("a busy check reports its average cores and the rest of the container separately", () => {
  const start = "0 0 0";
  const line = reportLine({ start, pid: 4242, now: 80_000, env: {}, cores: 8, dir: "/cg", procDir: "/proc", readFile: fs(files({ "/proc/4242/stat": stat(24000, 8000), "/cg/cpu.stat": "usage_usec 400000000\n" })) });
  assert.match(line, /this check used 320 CPU-s in 80 s \(4 cores on average\)/);
  assert.match(line, /the rest of this container \(agent sessions, other checks\) used 80 CPU-s \(1 cores\)/);
  assert.doesNotMatch(line, /thread budget/);
});

test("a host with no cgroup files still gets the check's own figure; one with no counters at all says unknown", () => {
  const onlyProc = fs({ "/proc/4242/stat": stat(2000, 0) });
  const line = reportLine({ start: "0 - 0", pid: 4242, now: 40_000, env: {}, cores: 4, dir: "/cg", procDir: "/proc", readFile: onlyProc });
  assert.equal(line, "check-all: cpu: this check used 20 CPU-s in 40 s (0.5 cores on average)");
  const unknown = "check-all: cpu: unknown (the machine's CPU counters could not be read)";
  assert.equal(reportLine({ start: "0 - -", pid: 4242, now: 40_000, env: {}, cores: 4, dir: "/cg", procDir: "/proc", readFile: fs({}) }), unknown);
  assert.equal(reportLine({ start: "garbage", pid: 4242, now: 40_000, env: {}, cores: 4, dir: "/cg", procDir: "/proc", readFile: onlyProc }), unknown);
  assert.equal(reportLine({ start: undefined, pid: 4242, now: 40_000, env: {}, cores: 4, dir: "/cg", procDir: "/proc", readFile: onlyProc }), unknown);
});

test("run as a script on made-up folders it prints the start text and the line, and exits 0 on nothing readable", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cpu-report-"));
  try {
    const cg = path.join(root, "cg"), proc = path.join(root, "proc");
    mkdirSync(cg);
    mkdirSync(path.join(proc, "77"), { recursive: true });
    writeFileSync(path.join(cg, "cpu.stat"), "usage_usec 10000000\n");
    writeFileSync(path.join(proc, "77", "stat"), stat(100, 0));
    writeFileSync(path.join(proc, "loadavg"), "1.00 1.00 1.00 1/1 1\n");
    const env = { ...process.env, BOSSMAN_CGROUP_DIR: cg, BOSSMAN_PROC_DIR: proc, BOSSMAN_CHECK_THREADS: "3" };
    const start = execFileSync("node", [script, "start", "77"], { env, encoding: "utf8" }).trim();
    assert.match(start, /^\d{10,} 10 1$/);
    // The same files a minute of wall time later cannot be faked here, so a start stamped a minute ago stands in for it.
    const old = `${Date.now() - 60_000} 10 0`;
    const line = execFileSync("node", [script, "report", old, "77"], { env, encoding: "utf8" }).trim();
    assert.match(line, /^check-all: cpu: this check used 1 CPU-s in 6\d s/);
    assert.match(line, /thread budget 3/);
    const empty = mkdtempSync(path.join(tmpdir(), "cpu-report-none-"));
    try {
      const none = execFileSync("node", [script, "report", "x", "77"], { env: { ...process.env, BOSSMAN_CGROUP_DIR: empty, BOSSMAN_PROC_DIR: empty }, encoding: "utf8" }).trim();
      assert.match(none, /cpu: unknown/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
