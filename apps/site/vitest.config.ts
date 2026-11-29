import { defineConfig } from "vitest/config";
import { checkThreads } from "../../scripts/check-threads.mjs";
import { guardVitest } from "../../scripts/vitest-guard.mjs";

// Keeps whole-suite runs at the merge gate for agent sessions; see scripts/vitest-guard.mjs.
guardVitest();

// A GitHub-sized limit for the browser walks (BOS-3087, as apps/web's and apps/runner's configs already do). A guide
// walk in Chromium takes about 3 s here and over 5 s on a slower merge-check machine, so the 5 s default failed it
// there (callout-code-render). 30 s is still a real limit: a walk that hangs, or a page that never draws, still fails.
// Worker cap: one CPU budget for every part of a check (see scripts/check-threads.mjs).
export default defineConfig({
  test: { setupFiles: ["./test/setup-env.ts"], testTimeout: 30_000, hookTimeout: 30_000, maxWorkers: checkThreads() },
});
