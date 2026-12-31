// BOS-3923: which server test files may share a process in the check lane (vitest `isolate: false`), and which keep one
// process each. Sharing saves the per-file start-up (loading the server's modules again, about 40% of a check's test CPU on a
// 59-file sample), but a file that changes process-wide state, or mocks a module another file already loaded, breaks the files
// that run after it in the same worker. So a file stays isolated when its name is in a family measured to break when shared
// (the merge, review and deploy machinery) or its text changes anything process-wide. Every other file is shared.
// A new file that fails only when shared: add its name here (or its first word to ISOLATED_NAME), or set BOSSMAN_TEST_SHARE_PROCESS=0
// to run one process per file again.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Name families measured to fail when shared (BOS-3923, runC): merge-ci-gate, review, merge-line, merge-pin, merge-retarget,
// merge-train-landing, owner-facts-record, bounce-record, plan-risk, company-import, netguard-extras-routes; the rest of the
// family names (deploy, update, watchdog, maintenance, queue, wake, sweep, runner, check) hold the same shared machinery.
// BOS-5244: cost-repair-readout-speed and hot-path-budget seed 100k+ rows into PGlite (WASM linear memory never shrinks),
// bloating a shared worker to ~1.9 GB for the rest of its chunk; keeping them isolated frees their WASM memory on exit.
export const ISOLATED_NAME = /merge|review|deploy|gate|check|update|watchdog|maintenance|queue|landing|train|runner|wake|sweep|import|owner-facts|bounce|plan-risk|netguard|cost-repair-readout-speed|hot-path-budget/;

// Text that changes something every later file in the worker would see: mocks, stubs, fake timers, spies, environment variables,
// the working folder, global values, process listeners, and child processes.
export const ISOLATED_TEXT =
  /vi\.(mock|doMock|stubGlobal|stubEnv|useFakeTimers|useRealTimers|spyOn|resetModules)|process\.env\.[A-Za-z_]+ *=[^=]|process\.env\[[^\]]*\] *=[^=]|delete process\.env|process\.chdir|(?:globalThis|\(globalThis as [^)]*\))(?:\.[A-Za-z_]+ *\+|[^=]*=[^=])|process\.on\(|execSync|execFile|spawn/;

export function sharesProcess(file: string, text: string): boolean {
  return !ISOLATED_NAME.test(path.basename(file)) && !ISOLATED_TEXT.test(text);
}

// Splits the server's test files (paths relative to the package folder) into those that may share a process and those that may not.
export function splitTestFiles(pkgDir: string): { shared: string[]; isolated: string[] } {
  const shared: string[] = [];
  const isolated: string[] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(path.join(pkgDir, rel), { withFileTypes: true })) {
      const p = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".test.ts")) (sharesProcess(p, readFileSync(path.join(pkgDir, p), "utf8")) ? shared : isolated).push(p);
    }
  };
  walk("test");
  return { shared, isolated };
}
