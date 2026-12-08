// BOS-3641: a refused form value in plain words. Zod's own text ("name: Too small: expected string to have
// >=1 characters") is written for programmers and names the field as the code spells it, so the owner saw both.
import type { ZodError } from "zod";

/** The general sentence, for an issue with no field or none this can word. */
export const REFUSED_INPUT_GENERAL = "One of the values on this form wasn't accepted. Check it and try again.";

/** A field key as words: "scopeKind" → "Scope kind", "limit_usd" → "Limit usd". Array indexes are skipped. */
export function fieldWords(path: readonly PropertyKey[]): string | null {
  const key = [...path].reverse().find((p): p is string => typeof p === "string" && p.length > 0);
  if (!key) return null;
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : null;
}

type Issue = ZodError["issues"][number];

/** How Zod's built-in English messages begin ("Too small: …", "Invalid option: …", "Invalid email address", "Unrecognized key: …"). */
const ZOD_DEFAULT = /^(Too (small|big)\b|Invalid\b|Unrecognized key)/;

/** One refused value as a sentence the web app can show as it is. */
export function refusedInputMessage(issue: Issue | undefined): string {
  if (!issue) return REFUSED_INPUT_GENERAL;
  // A sentence we wrote ourselves (a refine, or a message given to .min/.max) is kept as it is. Zod's own
  // English messages all start with one of these words, so anything else is ours.
  if (issue.message && !ZOD_DEFAULT.test(issue.message)) return issue.message;
  const field = fieldWords(issue.path);
  if (!field) return REFUSED_INPUT_GENERAL;
  switch (issue.code) {
    case "too_small":
      if (issue.origin === "string") return Number(issue.minimum) <= 1 ? `${field} can't be empty.` : `${field} is too short: it needs at least ${issue.minimum} characters.`;
      if (issue.origin === "array" || issue.origin === "set") return `${field} needs at least ${issue.minimum}.`;
      return `${field} is too small: the lowest it can be is ${issue.minimum}.`;
    case "too_big":
      if (issue.origin === "string") return `${field} is too long: it can have at most ${issue.maximum} characters.`;
      if (issue.origin === "array" || issue.origin === "set") return `${field} has too many: at most ${issue.maximum}.`;
      return `${field} is too large: the highest it can be is ${issue.maximum}.`;
    case "invalid_value":
      return `${field} isn't one of the choices this form offers. Reload the page and pick again.`;
    case "invalid_type":
      // Zod leaves the value itself out of the issue, so "missing" is read from its own text.
      return /received undefined/.test(issue.message) ? `${field} is missing.` : `${field} isn't the right kind of value.`;
    case "invalid_format":
      return `${field} isn't written the right way. Check it and try again.`;
    default:
      return `${field} wasn't accepted. Check it and try again.`;
  }
}
