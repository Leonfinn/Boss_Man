import { readFileSync } from "node:fs";
import { freemem } from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { checkThreads } from "../../scripts/check-threads.mjs";
import { guardVitest } from "../../scripts/vitest-guard.mjs";
import { splitTestFiles } from "./test/process-sharing.js";
import StaggerSequencer from "./test/stagger-sequencer.js";
import { workerExecArgv } from "./test/worker-heap.js";

// Keeps whole-suite runs at the merge gate for agent sessions; see scripts/vitest-guard.mjs.
guardVitest();

// Each worker holds its own in-process Postgres: measured ~0.9 GB per worker plus ~0.6 GB for the
// rest (peak 1.5 GB at 1 worker, 2.3 GB at 2, 3.3 GB at 4).
// Sized from the memory still FREE in the cgroup (limit minus what everyone in it is using now, not
// counting reclaimable file cache), not from the limit: on a shared runner several agents run this
// suite at once, and sizing from the limit made each of them assume it had the box to itself, so
// together they went over 8 GB and the OOM killer took one. Backing off by headroom bounds every
// caller, including plain `pnpm test`, without a lock that a crashed run could leave held. It can still
// race when two runs start in the same second, so check-all.sh also caps the count
// (BOSSMAN_TEST_MAX_WORKERS). BOSSMAN_TEST_WORKERS forces an exact count. CI (16 GB, empty) still gets 4.
const GB = 2 ** 30;
function readNum(path: string) {
  try {
    const v = readFileSync(path, "utf8").trim();
    const n = Number(v);
    return v === "max" || !Number.isFinite(n) ? undefined : n;
  } catch {
    return undefined;
  }
}
function workers() {
  const forced = Number(process.env.BOSSMAN_TEST_WORKERS);
  if (forced >= 1) return Math.floor(forced);
  let free = freemem();
  const max = readNum("/sys/fs/cgroup/memory.max"); // cgroup v2; "max" = unlimited
  const current = readNum("/sys/fs/cgroup/memory.current");
  if (max !== undefined && current !== undefined) {
    let cache = 0;
    try {
      cache = Number(/^inactive_file (\d+)/m.exec(readFileSync("/sys/fs/cgroup/memory.stat", "utf8"))?.[1] ?? 0);
    } catch {}
    free = Math.min(free, max - (current - cache));
  }
  // Never more than the check's CPU budget either (BOS-674, scripts/check-threads.mjs), so a small host isn't overrun.
  const cap = Math.min(checkThreads(), Number(process.env.BOSSMAN_TEST_MAX_WORKERS) >= 1 ? Math.floor(Number(process.env.BOSSMAN_TEST_MAX_WORKERS)) : 4);
  // 0.6 GB base + 0.9 GB per worker, keeping 1 GB spare for the rest of the run.
  return Math.max(1, Math.min(cap, Math.floor((free / GB - 1.6) / 0.9)));
}

// A shared worker keeps what its files leave behind (BOS-3923, 7 Dec: 542 shared files in 2 workers passed the check's 6.8 GB
// ceiling), so the shared files go in groups of 60 (BOSSMAN_TEST_SHARE_CHUNK; was 30 before BOS-5244), each its own vitest
// project. With each worker's V8 heap capped via execArgv (768 MB) and pooled stall-monitor histograms (BOS-5244), groups of
// 60 halve the Vite project graphs in the main vitest process (12 vs 23 projects, cutting main peak from 1.67 GB to 0.98 GB
// and 4-worker peak from 6.13 GB to 4.78 GB).
function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const split = process.env.BOSSMAN_TEST_SHARE_PROCESS === "1" ? splitTestFiles(fileURLToPath(new URL(".", import.meta.url))) : undefined;

export default defineConfig({
  test: {
    // Each test file opens its own in-process Postgres; scrypt hashing is deliberately slow.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: workers(),
    // BOS-5244: cap each worker's V8 heap (overrides NODE_OPTIONS for workers only; BOSSMAN_TEST_WORKER_HEAP_MB=0 disables).
    execArgv: workerExecArgv(),
    // BOS-3923: BOSSMAN_TEST_SHARE_PROCESS=1 (set by check-quick.sh and check-all.sh unless the caller sets it) lets the test
    // files that test/process-sharing.ts calls safe share a worker's process (vitest `isolate: false`), so each stops paying for
    // loading the server modules again; the other files keep one process each. Anything else (a hand run, =0): every file gets
    // a fresh process, as before.
    ...(split
      ? {
          projects: [
            ...chunks(split.shared, Number(process.env.BOSSMAN_TEST_SHARE_CHUNK) >= 1 ? Math.floor(Number(process.env.BOSSMAN_TEST_SHARE_CHUNK)) : 60).map((include, i) => ({
              extends: true as const,
              test: { name: `shared-${i + 1}`, include, isolate: false },
            })),
            { extends: true as const, test: { name: "isolated", include: split.isolated } },
          ],
        }
      : {}),
    // Don't start the four biggest files together (BOS-2220); see test/stagger-sequencer.ts.
    sequence: { sequencer: StaggerSequencer },
    globalSetup: ["test/global-setup.ts"],
    setupFiles: ["test/live-run-tokens.ts"],
  },
});
