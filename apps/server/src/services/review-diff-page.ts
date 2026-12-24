// One page of a ticket's diff for the review tool. A diff longer than a page is never cut silently:
// the page ends on a whole line, and a closing note says how many files and lines are left, names them,
// and gives the offset (or file path) that fetches the rest.
import type { UncommittedFiles } from "@boss-man/shared";

export const DIFF_PAGE_CHARS = 60_000;

/** Quotes file names for a warning or refusal so a newline can't start a line of its own, and caps the list. */
export function quoteFileList(files: string[], max = 10): string {
  const shown = files.slice(0, max).map((f) => JSON.stringify(f));
  const rest = files.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
}

/** BOS-4619: files listed as both the author's and foreign, where the reflogs couldn't tell an undo from a stale copy. */
export function overlappingFiles(u: { files?: string[]; foreign?: string[] }): string[] {
  const foreign = new Set(u.foreign ?? []);
  return (u.files ?? []).filter((f) => foreign.has(f));
}

/**
 * BOS-4619: the warning that heads a review diff when the ticket's copy has files that aren't on its branch. The diff
 * includes them, so without this a reviewer would read uncommitted code as if it were on the branch. Empty when clean,
 * or when an older runner sends no list.
 */
export function uncommittedWarning(uncommitted: UncommittedFiles | undefined): string {
  if (!uncommitted) return "";
  const files = uncommitted.files ?? [];
  const foreign = uncommitted.foreign ?? [];
  const overlap = overlappingFiles(uncommitted);
  const otherFiles = files.filter((f) => !overlap.includes(f));
  const otherForeign = foreign.filter((f) => !files.includes(f));
  const parts: string[] = [];
  if (overlap.length) {
    parts.push(`WARNING: the ticket's copy is at an older commit: it may have fallen behind its branch, or hold a staged undo of the last commit. These files in it are not on the branch: ${quoteFileList(overlap)}. The diff below includes them; don't approve code that isn't committed. Don't commit them unless you staged an undo on purpose (then commit it); otherwise restore the copy to its branch head (or ask the CEO if you're unsure how), and look before restoring, since restoring discards an intended undo. Then move the ticket to review again.`);
  }
  if (otherFiles.length) {
    if (foreign.length && !overlap.length) {
      parts.push(`WARNING: the ticket's copy has fallen behind its branch (its index is at an older commit), and these files in it are not on the branch: ${quoteFileList(otherFiles)}. The diff below includes them; don't approve code that isn't committed. Don't commit them: committing would undo newer commits on the branch. Restore the copy to its branch head (or ask the CEO if you're unsure how), looking before restoring since it discards any uncommitted changes, then move the ticket to review again.`);
    } else {
      parts.push(`WARNING: these files in the ticket's copy are not on the branch (uncommitted changes): ${quoteFileList(otherFiles)}. The diff below includes them; don't approve code that isn't committed. Commit or remove them, then move the ticket to review again.`);
    }
  }
  if (otherForeign.length) parts.push(`WARNING: these files in the ticket's copy are not on the branch (the copy fell behind its branch): ${quoteFileList(otherForeign)}. They aren't this ticket's work.`);
  return parts.length ? `${parts.join("\n\n")}\n\n` : "";
}

/**
 * BOS-2986: the warning that heads a review diff the runner couldn't measure from the default branch (BOS-2984's
 * `staleBase`). The runner fell back to the ticket's recorded start, which can sit hours behind the branch's real base,
 * so main's own changes show up as the branch's: BOS-2956's one-file branch listed 120 files. Empty when the base is good.
 */
export function staleBaseWarning(staleBase: string | undefined): string {
  if (!staleBase) return "";
  return `WARNING: this diff could not be measured from the main branch (${staleBase}). It is measured from the ticket's recorded start instead, so the files and patch below can include changes main made after that start, not only this branch's own. Don't judge the branch's scope from this list: ask for the diff again, or read the files you need with tickets file.\n\n`;
}

/** The header over the file list: says plainly when the list isn't only the branch's own changes. */
export function diffFilesHeading(staleBase: string | undefined): string {
  return staleBase ? "Files changed since the recorded start (may include main's changes, not only this branch's):" : "Files:";
}

type Section = { path: string; start: number };

/** Where each file's part of a unified diff starts (a "diff --git a/x b/y" line). */
function sections(diff: string): Section[] {
  const out: Section[] = [];
  const re = /^diff --git a\/(.+?) b\/(.+)$/gm;
  for (let m = re.exec(diff); m; m = re.exec(diff)) out.push({ path: m[2]!, start: m.index });
  return out;
}

const lineCount = (s: string) => (s ? s.split("\n").length - (s.endsWith("\n") ? 1 : 0) : 0);

export interface DiffPageInput {
  diff: string;
  /** Read only this file's part of the diff. */
  path?: string;
  /** Character offset into the diff (or into the one file's part) to start from; the cut note gives the next one. */
  offset?: number;
  limit?: number;
}

export function pageDiff({ diff, path, offset = 0, limit = DIFF_PAGE_CHARS }: DiffPageInput): { text: string; error?: string } {
  const all = sections(diff);
  let body = diff;
  let scope = "the diff";
  let paths = all;
  if (path) {
    const i = all.findIndex((s) => s.path === path);
    if (i < 0) return { text: "", error: `No file ${path} in this diff. Files in it:\n${all.map((s) => s.path).join("\n") || "(none)"}` };
    body = diff.slice(all[i]!.start, all[i + 1]?.start ?? diff.length);
    scope = path;
    paths = [];
  }
  if (offset < 0 || offset > body.length) return { text: "", error: `offset ${offset} is outside ${scope} (${body.length} characters).` };
  let end = Math.min(body.length, offset + limit);
  if (end < body.length) {
    const nl = body.lastIndexOf("\n", end - 1);
    if (nl > offset) end = nl + 1; // end on a whole line
  }
  const page = body.slice(offset, end);
  if (end >= body.length) {
    return { text: offset === 0 ? page : `${page}\n[End of ${scope}: you have now read all of it.]` };
  }
  const rest = body.slice(end);
  const arg = path ? `path "${path}" offset ${end}` : `offset ${end}`;
  // Files not yet started, and the file the cut falls inside (its remainder is still unread).
  const notStarted = paths.filter((s) => s.start >= end).map((s) => s.path);
  const inside = paths.filter((s) => s.start < end).pop();
  const left = [...(inside ? [`${inside.path} (rest of this file)`] : []), ...notStarted];
  const filesNote = path ? "" : `, ${left.length} file(s) left: ${left.join(", ")}`;
  return {
    text: `${page}\n[DIFF CUT HERE: characters ${offset}-${end} of ${body.length} of ${scope} shown; ${lineCount(rest)} line(s) not shown${filesNote}. You have NOT read it all. Call review action diff again with ${arg} for the next part, or with path set to one file to read just that file.]`,
  };
}
