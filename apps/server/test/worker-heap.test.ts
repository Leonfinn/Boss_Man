// BOS-5244: server vitest workers cap their V8 old-space heap via execArgv so dead Fastify/Drizzle test objects are
// collected promptly beside PGlite's ~550 MB WASM footprint, keeping 4-worker checks under the 6.9 / 7.0 GB guard.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script, no declaration file
import { checkThreads } from "../../../scripts/check-threads.mjs";
import { DEFAULT_WORKER_HEAP_MB, MIN_WORKER_HEAP_MB, workerExecArgv, workerHeapMb } from "./worker-heap.js";

const GB = 1024 ** 3;

describe("server vitest worker heap cap (BOS-5244)", () => {
  it("defaults to 768 MB, honours valid overrides, disables on 0, and rejects invalid or tiny values", () => {
    expect(DEFAULT_WORKER_HEAP_MB).toBe(768);
    expect(workerHeapMb({})).toBe(768);
    expect(workerExecArgv({})).toEqual(["--max-old-space-size=768"]);
    expect(workerHeapMb({ BOSSMAN_TEST_WORKER_HEAP_MB: "1024" })).toBe(1024);
    expect(workerExecArgv({ BOSSMAN_TEST_WORKER_HEAP_MB: "1024" })).toEqual(["--max-old-space-size=1024"]);
    expect(workerHeapMb({ BOSSMAN_TEST_WORKER_HEAP_MB: "0" })).toBe(0);
    expect(workerExecArgv({ BOSSMAN_TEST_WORKER_HEAP_MB: "0" })).toEqual([]);
    for (const bad of ["", "abc", "-1", String(MIN_WORKER_HEAP_MB - 1), "999999"]) {
      expect(workerHeapMb({ BOSSMAN_TEST_WORKER_HEAP_MB: bad }), bad).toBe(DEFAULT_WORKER_HEAP_MB);
    }
  });

  it("overrides an inherited NODE_OPTIONS=--max-old-space-size=2048 in the spawned worker process", () => {
    const r = spawnSync(process.execPath, [...workerExecArgv({}), "-e", "console.log(Math.round(require('node:v8').getHeapStatistics().heap_size_limit / 1048576))"], {
      env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=2048" },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    const limitMb = Number(r.stdout.trim());
    // V8 adds young-generation space on top of max-old-space-size (~48 MB), so 768 MB yields ~816 MB, well under 2048 MB.
    expect(limitMb).toBeGreaterThanOrEqual(768);
    expect(limitMb).toBeLessThan(1024);
  });

  // BOS-4203: realistic busy-host check using measured peak figures rather than empty/single-slot estimates.
  // Shape 1: 14 GB 2-slot external check worker with 1 slot already busy (5.0 GB active) and 1.2 GB container/OS overhead,
  //          8 CPUs, 7168 MB per-check guard.
  // Shape 2: 28 GB 3-slot shared company runner beside a second company's runner and other containers, with 2 check slots
  //          already busy + agent sessions (18.5 GB active in cgroup, 1.5 GB reclaimable file cache -> 11.0 GB free),
  //          12 CPUs, 6912 MB per-check guard.
  it("keeps per-slot worker memory workable under realistic busy-host shapes (BOS-4203)", () => {
    const pgliteAndNodeOverheadMb = 620; // measured in leak-probe / self-deploy.test.ts: ~550 MB PGlite + ~70 MB Node/code
    const vitestMainMb = 950; // measured steady + startup overlap for main vitest process
    const perWorkerBoundMb = workerHeapMb({}) + pgliteAndNodeOverheadMb;

    // Shape 1: 14 GB external worker (2 slots, 1 already busy at 5.0 GB + 1.2 GB overhead -> 7.8 GB free, 8 CPUs).
    const workerFs = (files: Record<string, string>) => (p: string) => files[p];
    const externalBusy = workerFs({
      "/sys/fs/cgroup/memory.max": `${14 * GB}\n`,
      "/sys/fs/cgroup/memory.current": `${6.7 * GB}\n`,
      "/sys/fs/cgroup/memory.stat": `inactive_file ${0.5 * GB}\n`,
    });
    const extThreads = checkThreads({ env: { BOSSMAN_CHECK_SLOTS: "2", BOSSMAN_CHECK_SLOTS_BUSY: "1" }, cpus: 8, readFile: externalBusy });
    expect(extThreads).toBeGreaterThanOrEqual(2); // never pinned to 1 CPU
    expect(extThreads).toBeLessThanOrEqual(4);
    expect(vitestMainMb + extThreads * perWorkerBoundMb).toBeLessThan(7168);

    // Shape 2: 28 GB company runner (3 slots, 2 already busy + agents + other containers: 18.5 GB current, 1.5 GB cache -> 11 GB free, 12 CPUs).
    const runnerBusy = workerFs({
      "/sys/fs/cgroup/memory.max": `${28 * GB}\n`,
      "/sys/fs/cgroup/memory.current": `${18.5 * GB}\n`,
      "/sys/fs/cgroup/memory.stat": `inactive_file ${1.5 * GB}\n`,
    });
    const runnerThreads = checkThreads({ env: { BOSSMAN_CHECK_SLOTS: "3", BOSSMAN_CHECK_SLOTS_BUSY: "2" }, cpus: 12, readFile: runnerBusy });
    expect(runnerThreads).toBeGreaterThanOrEqual(2);
    expect(runnerThreads).toBeLessThanOrEqual(4);
    expect(vitestMainMb + runnerThreads * perWorkerBoundMb).toBeLessThan(6912);
  });
});
