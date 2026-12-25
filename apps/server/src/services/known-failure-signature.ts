/**
 * BOS-3671: what identifies a check failure for the known-failures record (known-failures.ts), so a cause and fix found once are
 * shown on the same failure and never on another one.
 *
 * It is stricter than the BOS-3247 failure key (check-failure-key.ts), which only has to group failures within 2 hours: there a
 * step with no error-looking line (ShellCheck, the list guards, a merge clash) falls back to the log's closing "check-quick: FAILED",
 * the same for every such failure. Here the signature comes from the failed step's own output and nothing else.
 *
 * The failed step: the quick check prints "FAIL  <step>" and then the step's last lines; the full check streams each step's output
 * and then prints "check-all: step <step> took 12s (exit 1, ...)". That is its last step line, except after a typecheck: the other
 * packages are still typechecked and a SKIP line says so (BOS-4792), and the first failed one counts. Within that step, by what it ran:
 *   - a shell test: its last FAIL line and what followed;
 *   - a web build: the bundler's error block;
 *   - vitest: the failing test (or test file) and the message under it, an unhandled error, or the tests that skipped. Passing tests
 *     log error lines of their own, so a line outside vitest's own report never counts;
 *   - ShellCheck and the list guards: the whole output, because one rule's wording is the same in every file;
 *   - anything else: the first error line that says something specific, else the whole output.
 * A log that shows no failed step is matched only on a failing test it names.
 *
 * A failure that shows nothing specific has no signature (null): it is neither recorded nor matched. When in doubt the rule
 * splits one failure into two (a missed "Seen before") rather than joining two into one (a wrong cause on someone's bounce).
 */
import { createHash } from "node:crypto";
import { checkLogFacts, failingLines, normaliseFailure } from "@boss-man/shared";
import { ciBaseKey } from "./check-failure-key.js";

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const TEXT_MAX = 200;

/** Words that only say that something failed. A line with nothing else (ids and numbers aside) identifies no failure. */
const GENERIC = new Set(
  (
    "error errors fail failed failing fails failure failures fatal exception unhandled caught command process exited exit exits code status signal " +
    "elifecycle lifecycle pnpm npm npx exec vitest node script scripts typecheck build lint step steps test tests testfile file files suite suites check checks " +
    "quick all passed skipped total timed out timeout after with the an in of to at for and is was were by on run running during completed " +
    "complete done ms sec secs seconds min minutes found see above below full output log line lines subtests this one more first " +
    "automatic merge fix conflicts then commit result details"
  ).split(" "),
);

/** One line without what changes between tickets: absolute paths become file names, ids, hashes, temp paths and numbers go. */
function normaliseLine(line: string): string {
  return normaliseFailure(
    line
      .replace(/\/tmp\/[^\s/:'"(),]+(?![^\s:'"(),])/g, "<tmp>")
      .replace(/(^|[\s(:'"=,[])\/(?:[^\s/:'"(),]+\/)+([^\s/:'"(),]+)/g, "$1$2"),
  );
}

/** Whether a normalised line says something about this failure, not only that there was one. */
function specific(line: string): boolean {
  const words = line.replace(/<\w+>/g, " ").replace(/\berr_\w+/g, " ").replace(/@[\w-]+\/[\w-]+/g, " ").match(/[a-z_]{2,}/g) ?? [];
  return words.some((w) => !GENERIC.has(w));
}

/** Long text keeps its start readable and a hash of all of it, so two failures that differ only near the end stay apart. */
function clip(text: string): string {
  return text.length <= TEXT_MAX ? text : `${text.slice(0, TEXT_MAX)}… #${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
}

/** Several lines as one text, or null when none of them says anything specific. */
function joined(lines: string[]): string | null {
  const said = lines.map(normaliseLine).filter(Boolean);
  return said.some(specific) ? said.join(" ") : null;
}

function findLast(lines: string[], wanted: RegExp): number {
  let i = lines.length - 1;
  while (i >= 0 && !wanted.test(lines[i]!)) i--;
  return i;
}

const stepHeader = (line: string) => checkLogFacts(line).steps[0] ?? null;
/** The test a line reports as failed, or the test file that failed to load. Its own duration ("12ms") is not part of the name. */
function namedTest(line: string): string | null {
  const f = checkLogFacts(line);
  return f.test?.replace(/\s+\d+(?:\.\d+)?\s*m?s$/, "") ?? f.files[0] ?? null;
}
/** The lines that end a step's output: the next step's line, or the script's own closing line. */
const STEP_END = /^(?:(?:PASS|FAIL|SKIP|INFO|SQUEEZE)\s|check-(?:quick|all):)/;
/** The end of the message under a failing test: a stack frame, a code pointer or a rule. */
const MESSAGE_END = /^\s*(?:❯|⎯|at\s|\d+\|)/;
/** Our own scripts' closing lines name a file or a guard, not what went wrong; an assertion with no test name says too little. */
const SUMMARY = /^(?:::error|(?:test-shell|check-[\w-]+|vitest-guard)(?: all)?:|assertionerror\b)/;
/** pnpm's own lines around a script: the command it echoes and its closing "it failed". */
const PNPM = /^\s*(?:ELIFECYCLE\b|ERR_PNPM_|Exit status \d|[>$] )/;

/** check-all.sh's line for a step that failed, printed after the step's output; and the lines before which that output starts. */
const FULL_STEP_FAILED = /^check-all: step (\S+) took \d+s \(exit [1-9]\d*\b/;
const FULL_STEP_EDGE = /^(?:PASS check-all:|check-all: (?:step|budget) )/;
/** check-all.sh's line when it stops after its typecheck steps, and the last step line of a step that is not one of them. */
const TYPECHECK_STOP = /^SKIP {2}.*: a typecheck failed$/;
const OTHER_STEP = /^check-all: step (?!typecheck:)/;

type Step = { name: string | null; full: boolean; lines: string[] };

/** The part of the log that belongs to the failed step, and the step's name without its counts and lists. */
function failedStep(log: string): Step {
  let lines = log.replace(ANSI, "").split("\n").map((l) => l.replace(/\r$/, ""));
  // A cut log starts with a summary the runner put there, then part of a line.
  if (/^\[Earlier in the log: /.test(lines[0] ?? "")) lines = lines.slice(2);

  // The full check stops at the failed step, or after its typechecks with a SKIP line, so only its own closing lines may follow: a
  // check log printed inside a test's output has more after it.
  const closes = (at: number) => at >= 0 && lines.slice(at + 1).every((l) => !l.trim() || l.startsWith("check-all:"));
  const stop = findLast(lines, TYPECHECK_STOP);
  let failed = findLast(lines, FULL_STEP_FAILED);
  if (closes(stop)) {
    const from = findLast(lines.slice(0, stop), OTHER_STEP);
    failed = lines.findIndex((l, i) => i > from && i < stop && FULL_STEP_FAILED.test(l));
  } else if (!closes(failed)) failed = -1;
  if (failed >= 0) {
    const before = lines.slice(0, failed);
    return { name: FULL_STEP_FAILED.exec(lines[failed]!)![1]!, full: true, lines: before.slice(findLast(before, FULL_STEP_EDGE) + 1) };
  }

  const at = lines.findIndex((l) => stepHeader(l) !== null);
  const test = lines.findIndex((l) => namedTest(l) !== null);
  if (at < 0 || (test >= 0 && test <= at)) return { name: null, full: false, lines };
  const end = lines.findIndex((l, i) => i > at && STEP_END.test(l) && !namedTest(l));
  return { name: normaliseLine(stepHeader(lines[at]!)!.replace(/\s*\(.*$/, "")) || null, full: false, lines: lines.slice(at + 1, end < 0 ? undefined : end) };
}

/** The first failing test the lines name, with the message under it. */
function failingTest(lines: string[]): string | null {
  // vitest prints the message under its "FAIL" lines; an earlier "×" line may carry only the name.
  let at = lines.findIndex((l) => /^\s*FAIL\s/.test(l) && namedTest(l) !== null);
  if (at < 0) at = lines.findIndex((l) => namedTest(l) !== null);
  if (at < 0) return null;
  const name = normaliseLine(namedTest(lines[at]!)!);
  let i = at + 1;
  while (i < lines.length && (!lines[i]!.trim() || namedTest(lines[i]!) !== null)) i++; // tests that failed with one message are listed together
  const message: string[] = [];
  for (; i < lines.length && !MESSAGE_END.test(lines[i]!) && !STEP_END.test(lines[i]!) && namedTest(lines[i]!) === null; i++) message.push(normaliseLine(lines[i]!));
  return [name, message.filter(Boolean).join(" ")].filter(Boolean).join(" > ");
}

const VITEST = /^\s*(?:RUN\s+v\d|Test Files\s+\d|(?:stdout|stderr) \| )/;
/** What vitest itself reports as failed. Its report comes after every test's own output, so only what follows its last banner counts. */
function vitestFailure(lines: string[]): string | null {
  const banner = Math.max(findLast(lines, /⎯ Failed Tests \d+ ⎯/), findLast(lines, /⎯ Failed Suites \d+ ⎯/));
  if (banner >= 0) return failingTest(lines.slice(banner + 1));
  // The banner can be cut off the start of a long report: everything left is then after it.
  if (lines.some((l) => /^\s*Test Files\s.*\b\d+ failed\b/.test(l))) return failingTest(lines);

  const unhandled = findLast(lines, /⎯ Unhandled Errors ⎯/);
  if (unhandled >= 0) {
    const report = lines.slice(unhandled + 1);
    const start = report.findIndex((l) => /⎯ Unhandled \w+ ⎯/.test(l)) + 1;
    if (!start) return null;
    const end = report.findIndex((l, i) => i >= start && MESSAGE_END.test(l));
    const message = joined(report.slice(start, end < 0 ? undefined : end));
    const file = report.map((l) => /originated in "([^"]+)"/.exec(l)?.[1]).find(Boolean);
    return message && [file && normaliseLine(file), message].filter(Boolean).join(" > ");
  }

  // Every test passed and the run still failed: tests that must not skip did.
  const skips = findLast(lines, /^\s*check-no-skips: /);
  if (skips <= findLast(lines, /^\s*Duration\s/)) return null;
  const end = lines.findIndex((l, i) => i > skips && STEP_END.test(l));
  return joined(lines.slice(skips + 1, end < 0 ? undefined : end));
}

/** The error the bundler printed. Its message alone ("Unexpected token") is the same in every file, so the file and code lines under it count too. */
function buildFailure(lines: string[]): string | null {
  const start = findLast(lines, /^\s*error during build:/);
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && (/^\s*at /.test(l) || PNPM.test(l)));
  const block = lines.slice(start + 1, end < 0 ? undefined : end);
  // The first-load limit reads the built page even when the bundling failed, and its "no such file" then replaces the real error:
  // every failed build of a fresh checkout ends in this one line.
  if (block.some((l) => /ENOENT.*dist\/index\.html/.test(l))) return null;
  return joined(block);
}

/** What a shell test said when it stopped. test-shell.sh stops at the first failed test and names it last. */
function shellTestFailure(lines: string[], marker: number): string | null {
  const test = /test-shell: FAILED (\S+)/.exec(lines[marker]!)![1]!;
  const said = lines.slice(0, marker);
  const from = findLast(said, /(?:^\s*|:\s+)(?:FAIL|not ok)\b/);
  const message = from < 0 ? null : joined(said.slice(from));
  return message && `${normaliseLine(test)} > ${message}`;
}

function firstErrorLine(lines: string[]): string | null {
  for (const raw of lines) {
    if (PNPM.test(raw) || !failingLines(raw, 1).length) continue;
    const line = normaliseLine(raw);
    if (specific(line) && !SUMMARY.test(line) && !line.endsWith(":")) return line;
  }
  return null;
}

/** What went wrong in the failed step, or null when its output does not say. */
function failureIn({ name, full, lines }: Step): string | null {
  const shellTest = findLast(lines, /^\s*test-shell: FAILED \S+\.sh \(exit \d+\)/);
  if (shellTest >= 0 && lines.slice(shellTest + 1).every((l) => !l.trim())) return shellTestFailure(lines, shellTest);
  if (name && /^build\b/.test(name)) return buildFailure(lines);
  if ((full && name!.startsWith("test:")) || lines.some((l) => VITEST.test(l))) return vitestFailure(lines);
  if (full && name === "shell-tests") return null;

  // With no failed step in sight, an error-looking line may come from anything that ran. node's own test runner names no file.
  if (!name) return lines.some((l) => /^\s*(?:#|ℹ) fail [1-9]/.test(l)) ? null : failingTest(lines);

  const whole = () => joined(lines.filter((l) => !PNPM.test(l) && specific(normaliseLine(l))));
  if (/shellcheck/.test(name) || (full && !name.startsWith("typecheck:"))) return whole();
  return failingTest(lines) ?? firstErrorLine(lines) ?? whole();
}

/** The signature of a failed check from its log, or null when the log shows nothing that identifies the failure. */
export function logSignature(log: string): string | null {
  const step = failedStep(log);
  const what = failureIn(step);
  return what && `check-step:${step.name ?? "check"}:${clip(what)}`;
}

/** The signature of a failed GitHub CI job, or null when GitHub named only the job and step, or a line that says nothing more. */
export function ciSignature(f: { workflow?: string; job: string; step?: string; test?: string | null }): string | null {
  if (!f.test) return null;
  const line = normaliseLine(f.test);
  if (line.endsWith(":") || !specific(line.replace(/^\S+:<n>:\s*/, ""))) return null;
  return `${ciBaseKey(f.workflow, f.job, f.step)} > ${clip(line)}`;
}
