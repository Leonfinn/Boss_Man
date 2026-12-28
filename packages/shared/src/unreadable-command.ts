import { commandRisks, hasReadablePush, hasSecretPathOrVar, matchesDestructive, PUSHING, type Risk } from "./destructive.js";
import { removesReservedTmpEntry } from "./explain.js";
import { shellWritesProtectedFile } from "./protected-files.js";

/**
 * BOS-5036: commands whose ONLY risk is a part Boss Man couldn't read (a script path, program,
 * option, subcommand, `find`/`tar` option or inline code held in a shell variable, or an unparsed
 * command) are refused at once with how to retype them, raising no card.
 *
 * Refusal grants nothing: any command that also holds a readable delete, push, secret read,
 * protected-file write, reserved /tmp removal, piped code or process substitution keeps today's route.
 */
export const UNREADABLE_COMMAND_REFUSAL_RULE =
  "A command Boss Man can't read is refused; retype it in full";

export const UNREADABLE_COMMAND_HINT =
  "Boss Man refused this command without raising a card because it couldn't read part of it (a program, script path, option or inline code held in a shell variable, or syntax it couldn't parse). Type the command out in full with the folder's real path and no shell variables standing in for the program, path or options (for example node /path/to/scratch/check.mjs, find /path/to/folder -type f, or tar -xf /path/to/archive.tar -C /path/to/out). For inline code that needs a value, pass the value as an argument instead of expanding a variable inside the code (for example node -e 'console.log(process.argv[1])' \"$NAME\"). This request was refused at once and no one was asked.";

const MAX_LENGTH = 50_000;
const PUSHING_RE = new RegExp(PUSHING, "i");

/** True when a risk was raised only because Boss Man couldn't read part or all of the command (BOS-5036). */
export function isUnreadableRisk(r: Risk): boolean {
  return r.kind === "destroys" && r.unreadable === true;
}

/**
 * True when `command` has at least one risk, every risk is unreadable-only, and none of the
 * readable safety nets (legacy DESTRUCTIVE/PUSHING, protected-file writes, reserved /tmp removals)
 * match it.
 */
export function isUnreadableOnly(command: string | string[], known?: Risk[]): boolean {
  const joined = Array.isArray(command) ? command.join(" ") : command;
  if (!joined) return false;
  const risks = known ?? commandRisks(command);
  if (risks.length === 0 || !risks.every(isUnreadableRisk)) return false;
  if (matchesDestructive(joined) || PUSHING_RE.test(joined) || hasReadablePush(joined)) return false;
  if (hasSecretPathOrVar(joined)) return false;
  if (shellWritesProtectedFile(command) || removesReservedTmpEntry(joined)) return false;
  return true;
}

/**
 * Fixed refusal text to send the agent when `command` is unreadable-only, else null.
 * Never echoes command text and never fires on readable deletes, pushes, secrets, piped code or protected-file writes.
 */
export function unreadableCommandRefusal(command: string | string[]): string | null {
  const joined = Array.isArray(command) ? command.join(" ") : command;
  if (!joined || joined.length > MAX_LENGTH) return null;
  return isUnreadableOnly(command) ? UNREADABLE_COMMAND_HINT : null;
}
