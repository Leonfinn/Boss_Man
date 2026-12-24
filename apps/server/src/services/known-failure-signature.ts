/**
 * BOS-3671: what identifies a check failure for the known-failures record (known-failures.ts), so a cause and fix found once are
 * shown on the same failure and never on another one.
 *
 * It is stricter than the BOS-3247 failure key (check-failure-key.ts), which only has to group failures within 2 hours: there a
 * step with no error-looking line (ShellCheck, the list guards, a merge clash) falls back to the log's closing "check-quick: FAILED",
 * the same for every such failure. Here the signature comes from the failed step's own output, the first of:
 *   1. the failing test (or test file) and the message under it;
 *   2. the first error line that says something specific;
 *   3. the step's whole output, when no single line names the failure.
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
    "automatic merge fix conflicts then commit result"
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

/** The part of the log that belongs to the first failed step, and the step's name without its counts and lists. */
function failedStep(log: string): { step: string; lines: string[] } {
  let lines = log.replace(ANSI, "").split("\n").map((l) => l.replace(/\r$/, ""));
  // A cut log starts with a summary the runner put there, then part of a line.
  if (/^\[Earlier in the log: /.test(lines[0] ?? "")) lines = lines.slice(2);
  const at = lines.findIndex((l) => stepHeader(l) !== null);
  const test = lines.findIndex((l) => namedTest(l) !== null);
  if (at < 0 || (test >= 0 && test <= at)) return { step: "check", lines };
  const end = lines.findIndex((l, i) => i > at && STEP_END.test(l) && !namedTest(l));
  const step = normaliseLine(stepHeader(lines[at]!)!.replace(/\s*\(.*$/, "")) || "check";
  return { step, lines: lines.slice(at + 1, end < 0 ? undefined : end) };
}

/** The signature of a failed check from its log, or null when the log shows nothing that identifies the failure. */
export function logSignature(log: string): string | null {
  const { step, lines } = failedStep(log);
  const signature = (what: string) => `check-step:${step}:${clip(what)}`;

  // vitest prints the message under its "FAIL" lines; an earlier "×" line may carry only the name.
  const isFail = (l: string) => /^\s*FAIL\s/.test(l);
  let at = lines.findIndex((l) => isFail(l) && namedTest(l) !== null);
  if (at < 0) at = lines.findIndex((l) => namedTest(l) !== null);
  if (at >= 0) {
    const name = normaliseLine(namedTest(lines[at]!)!);
    let i = at + 1;
    while (i < lines.length && (!lines[i]!.trim() || namedTest(lines[i]!) !== null)) i++; // tests that failed with one message are listed together
    const message: string[] = [];
    for (; i < lines.length && !MESSAGE_END.test(lines[i]!) && !STEP_END.test(lines[i]!) && namedTest(lines[i]!) === null; i++) message.push(normaliseLine(lines[i]!));
    return signature([name, message.filter(Boolean).join(" ")].filter(Boolean).join(" > "));
  }

  for (const raw of lines) {
    if (!failingLines(raw, 1).length) continue;
    const line = normaliseLine(raw);
    if (specific(line) && !SUMMARY.test(line) && !line.endsWith(":")) return signature(line);
  }

  // Only a step's own output can stand for the failure as a whole; a log with no named step is everything that ran.
  if (step === "check") return null;
  const all = lines.filter((l) => !/^\s*[>$] /.test(l)).map(normaliseLine).filter((l) => l && specific(l));
  return all.length ? signature(all.join(" ")) : null;
}

/** The signature of a failed GitHub CI job, or null when GitHub named only the job and step, or a line that says nothing more. */
export function ciSignature(f: { workflow?: string; job: string; step?: string; test?: string | null }): string | null {
  if (!f.test) return null;
  const line = normaliseLine(f.test);
  if (line.endsWith(":") || !specific(line.replace(/^\S+:<n>:\s*/, ""))) return null;
  return `${ciBaseKey(f.workflow, f.job, f.step)} > ${clip(line)}`;
}
