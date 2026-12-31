import { commandRisks, isUncheckedInlineRisk, matchesDestructive, PUSHING, type Risk } from "./destructive.js";

/**
 * BOS-4329. Routine inline interpreter checks (for example a reviewer's `node --input-type=module -e`
 * Playwright probe using template literals or `.$eval(`, or `python3 -c` with `re.compile(`) used to
 * hit the owner-tier destructive guard directly.
 *
 * When a command's ONLY risk is benign/unchecked inline interpreter code (no real file deletes,
 * pushes, secret/env reads, subprocesses, obfuscation, dynamic imports/variables, pipes or containers),
 * Boss Man refuses it at once with one fixed hint telling the agent to write the script to
 * `$BOSSMAN_SCRATCH` with its Write/Edit tool and run it by its literal path (already trusted under
 * BOS-1454/BOS-4027), and falls back to the company's CEO first if the runner is offline.
 *
 * Anything that deletes files, pushes, touches secrets, runs a subprocess or hides what it runs is
 * never refused here and keeps its owner-tier card.
 */
export const INLINE_CODE_REFUSAL_RULE = "Inline interpreter code is refused; run a script from $BOSSMAN_SCRATCH instead";
export const INLINE_CODE_HINT =
  "Boss Man refused this inline script without raising a card because inline interpreter code can't be checked safely. Write the script to a file in $BOSSMAN_SCRATCH with your Write or Edit tool, then run it by its literal path (for example node $BOSSMAN_SCRATCH/probe.mjs or python3 $BOSSMAN_SCRATCH/probe.py). This request was refused at once and no one was asked.";

const MAX_LENGTH = 50_000;

/**
 * True when `command` has at least one risk, every risk is unchecked benign inline interpreter code,
 * and neither the legacy DESTRUCTIVE nor PUSHING text nets match it. `known`: what commandRisks said of this same
 * command, when the caller has it already, so a long command isn't read twice (BOS-4917).
 */
export function isBenignInlineOnly(command: string | string[], known?: Risk[]): boolean {
  const joined = Array.isArray(command) ? command.join(" ") : command;
  if (!joined) return false;
  const risks = known ?? commandRisks(command);
  if (risks.length === 0 || !risks.every(isUncheckedInlineRisk)) return false;
  if (matchesDestructive(joined) || new RegExp(PUSHING, "i").test(joined)) return false;
  return true;
}

/**
 * Fixed refusal text to send the agent when `command` is benign inline interpreter code, else null.
 * Never echoes the command text and never fires on real deletes, pushes, secrets or hidden execution.
 */
export function inlineCodeRefusal(command: string | string[]): string | null {
  const joined = Array.isArray(command) ? command.join(" ") : command;
  if (!joined || joined.length > MAX_LENGTH) return null;
  return isBenignInlineOnly(command) ? INLINE_CODE_HINT : null;
}
