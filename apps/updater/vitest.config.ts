import { defineConfig } from "vitest/config";
import { checkThreads } from "../../scripts/check-threads.mjs";
import { guardVitest } from "../../scripts/vitest-guard.mjs";

// Keeps whole-suite runs at the merge gate for agent sessions; see scripts/vitest-guard.mjs.
guardVitest();

// The site's limit (BOS-3087), for the same reason: these tests take 1 to 110 ms of work here (about 1 s when they wait
// out the hand-over call), but on a merge-check machine with 17 tasks on 3 cores eight of them passed vitest's default 5 s
// (BOS-4698). 30 s is still a real limit: a move that never settles, or a wait on something that never comes, still fails.
// Worker cap: one CPU budget for every part of a check (see scripts/check-threads.mjs).
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000, maxWorkers: checkThreads() } });
