/**
 * BOS-3567: main can break between merges (a test with a fixed date expires, 4 Dec 14:00), and main only turned red from a check
 * of its own tip at a merge, so every branch failed the same untouched test and each was sent back as if it were its own fault.
 * The pure parts of the fix live here (no database), so check-queue.ts can use them without an import cycle:
 *  - the re-run job: one pre-review-kind job on main's tip that re-runs only the named test files (gateRerunCommand, BOS-2453),
 *    marked by its first line so the queue serves it at the front and its result decides main's state;
 *  - the failing test files a check log names, as repo paths (vitest prints them relative to their package).
 * The rules that use them are in main-rot.ts.
 */
import { checkLogFacts } from "@boss-man/shared";
import { CANT_RERUN_EXIT, gateRerunCommand, SAFE_TEST_PATH } from "./ci-flake.js";

/** First line of a main re-run's command: how the queue and the result handler tell it apart. */
export const MAIN_RERUN_MARK = "# boss-man: re-run on main's tip of tests two tickets failed (BOS-3567)";
/** Rule A: a second ticket failing the same untouched test file within this long asks for the re-run. */
export const SUSPECT_WINDOW_MS = 60 * 60_000;
/** Activity kinds this writes (main_red is shared with check-queue's tip check). */
export const MAIN_RED_KIND = "main_red";
export const MAIN_RERUN_QUEUED_KIND = "main_rerun_queued";
export const MAIN_RERUN_RESULT_KIND = "main_rerun_result";
export const CHECK_MAIN_FAULT_KIND = "check_main_fault";

export const isMainRerun = (j: { command?: string | null }) => !!j.command?.startsWith(MAIN_RERUN_MARK);

/**
 * The command for a re-run of `files` on main's tip. The request time is part of it on purpose: the queue answers a request with
 * an earlier pass of the same command on the same tree, and a test that broke with the clock passed on the same tree an hour ago.
 */
export function mainRerunCommand(files: string[], at: Date): string {
  return [MAIN_RERUN_MARK, `# files: ${files.join(" ")}`, `# asked: ${at.toISOString()}`, gateRerunCommand(files)].join("\n");
}

/** The files a main re-run's command re-runs (its "# files:" line), or [] for any other command. */
export function mainRerunFiles(command: string | null | undefined): string[] {
  if (!command || !isMainRerun({ command })) return [];
  const line = command.split("\n").find((l) => l.startsWith("# files: "));
  return line ? line.slice("# files: ".length).split(" ").filter(Boolean) : [];
}

/**
 * How a re-run ended: 0 passed, 1 a test failed (gateRerunCommand exits 1 only then). Anything else could not tell: a time-out, a
 * lost machine, CANT_RERUN_EXIT (no lockfile, file missing, nothing passed) or a failed install. Never red on those.
 */
export function rerunVerdict(exitCode: number | null, timedOut: boolean): "passed" | "failed" | "unclear" {
  if (timedOut || exitCode === null || exitCode === CANT_RERUN_EXIT) return "unclear";
  if (exitCode === 0) return "passed";
  return exitCode === 1 ? "failed" : "unclear";
}

/** Whether a repo path is the file a log named (by path suffix either way: `test/a.test.ts` and `apps/server/test/a.test.ts`). */
export const sameFile = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

/** Every one of `files` is among `of` (by sameFile). False for an empty list: no file named, nothing to pin on main. */
export const allWithin = (files: string[], of: string[]) => files.length > 0 && files.every((f) => of.some((o) => sameFile(o, f)));

/** BOS-4520: whether main's new commits touched any failing test file (by sameFile, so package-relative log paths match). */
export const mainTouchesTests = (mainFiles: readonly string[], tests: readonly string[]): boolean => mainFiles.some((f) => tests.some((t) => sameFile(f, t)));

/**
 * The failing test files a check log names, as repo paths where the log says which package ran them. vitest prints a file relative
 * to its package (`FAIL  test/a.test.ts > …`); check-quick and check-all name the package in the failed step's label
 * (`FAIL  whole-repo tests (apps/server, 64 files)`), and pnpm prints the package folder before its error
 * (`<checkout>/<jobId>/apps/server:`). A path the log gives no package for is kept as printed: it still matches by suffix, and a
 * re-run of it says it can't find it (never a fail).
 */
export function failingTestFiles(output: string, jobId?: string | null): string[] {
  const facts = checkLogFacts(output);
  if (!facts.files.length) return [];
  // not state: per-call locals of this pure function.
  const dirs = new Set<string>();
  for (const s of facts.steps) for (const m of s.matchAll(/\(([\w.@-]+(?:\/[\w.@-]+)+)[,)]/g)) dirs.add(m[1]!);
  if (!dirs.size && jobId) {
    for (const raw of output.split("\n")) {
      const at = raw.indexOf(`/${jobId}/`);
      const m = at >= 0 ? /^\s*(\S+):\s*$/.exec(raw.slice(at + jobId.length + 2)) : null;
      if (m && /^[\w.@-]+(?:\/[\w.@-]+)*$/.test(m[1]!)) dirs.add(m[1]!);
    }
  }
  const dir = dirs.size === 1 ? [...dirs][0]! : null;
  // not state: a per-call local that dedupes the paths.
  const out = new Set<string>();
  for (const f of facts.files) {
    const p = f.replace(/^(\.\/)+/, "");
    out.add(dir && !p.startsWith(`${dir}/`) ? `${dir}/${p}` : p);
  }
  return [...out].filter((p) => SAFE_TEST_PATH.test(p)).slice(0, 20);
}
