// One page of a ticket's diff for the review tool. A diff longer than a page is never cut silently:
// the page ends on a whole line, and a closing note says how many files and lines are left, names them,
// and gives the offset (or file path) that fetches the rest.
//
// BOS-4661: the runner may cut a big generated file or leave files past its size limit out of the
// diff text. The first page names every file cut or left out (not only a line at the very end), and
// asking for one changed file by path fetches its changes (or says plainly it was cut and how to read it).
import { isGeneratedDiffPath, parseDiffSections, RUNNER_CUT_PREFIX, type UncommittedFiles, type WorkspaceDiff } from "@boss-man/shared";

export const DIFF_PAGE_CHARS = 60_000;
export const RUNNER_CUT_MARK = RUNNER_CUT_PREFIX;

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
    parts.push(`WARNING: the ticket's copy is at an older commit: it may have fallen behind its branch, or hold a staged undo of recent commits. These files in it are not on the branch: ${quoteFileList(overlap)}. The diff below includes them; don't approve code that isn't committed. Don't commit them unless you staged an undo on purpose (then commit it); otherwise restore the copy to its branch head (or ask the CEO if you're unsure how), and look before restoring, since restoring discards an intended undo. Then move the ticket to review again.`);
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

type Section = { path: string; start: number; end: number };

/** Where each file's part of a unified diff starts and ends (a "diff --git a/x b/y" line). Uses the shared safe splitter (real newlines only, git-quoted paths handled). */
export function diffSections(diff: string): Section[] {
  return parseDiffSections(diff).map(({ path, start, end }) => ({ path, start, end }));
}

/** A changed file's section text, or null when the diff text doesn't include it. */
export function diffSectionForPath(diff: string, path: string): string | null {
  const sec = diffSections(diff).find((s) => s.path === path);
  return sec ? diff.slice(sec.start, sec.end) : null;
}

/** True when the text given for a file says the runner cut its diff (generated cap or size limit). Only a whole line that starts with the marker counts: diff content lines start with +, -, space or a backslash, so a source file that merely quotes the marker text is not treated as cut. */
export function sectionWasCut(text: string): boolean {
  return text.split("\n").some((line) => line.startsWith(RUNNER_CUT_PREFIX));
}

export type OmittedDiffFile = { path: string; why: "cut" | "left out"; generated: boolean };

/**
 * Files in the changed list that the diff text does not show in full, from the runner's `cutFiles`
 * plus the text itself. Missing sections only count when the runner says the diff was truncated, so
 * an ordinary short or malformed test diff is not called omitted.
 */
export function omittedDiffFiles(input: {
  diff: string;
  files?: readonly string[];
  truncated?: boolean;
  cutFiles?: WorkspaceDiff["cutFiles"];
}): OmittedDiffFile[] {
  const secs = diffSections(input.diff);
  const byPath = new Map(secs.map((s) => [s.path, s]));
  const explicit = new Set((input.cutFiles ?? []).map((c) => c.path));
  const filePaths = new Set(input.files ?? []);
  const paths = new Set<string>([...filePaths, ...secs.map((s) => s.path), ...explicit]);
  const last = secs[secs.length - 1];
  const out: OmittedDiffFile[] = [];
  for (const p of paths) {
    const sec = byPath.get(p);
    const text = sec ? input.diff.slice(sec.start, sec.end) : "";
    const cut = (sec && sectionWasCut(text)) || explicit.has(p);
    // An older runner sends no cutFiles: its slice ending on a newline can still be mid-file, so flag the last section.
    const partialOldRunner = !!sec && input.truncated && sec === last && (!input.cutFiles || !text.endsWith("\n"));
    const leftOut = !sec && input.truncated && filePaths.has(p);
    if (cut || partialOldRunner) out.push({ path: p, why: "cut", generated: isGeneratedDiffPath(p) });
    else if (leftOut) out.push({ path: p, why: "left out", generated: isGeneratedDiffPath(p) });
  }
  return out;
}

/** Hand-written changed files that the review tool did not show in full. Empty when only generated files were cut. */
export function omittedHandWrittenFiles(d: Pick<WorkspaceDiff, "files" | "diff" | "truncated" | "cutFiles">): string[] {
  return omittedDiffFiles({ diff: d.diff, files: d.files.map((f) => f.path), truncated: d.truncated, cutFiles: d.cutFiles })
    .filter((o) => !o.generated)
    .map((o) => o.path);
}

/** How to read a file the runner could not show in the diff text. */
export function howToReadFile(path: string): string {
  return `read it with review diff path "${path}", or with tickets file "${path}" at the branch head (or with git in the review copy if the runner is older and can't fetch one file)`;
}

const lineCount = (s: string) => (s ? s.split("\n").length - (s.endsWith("\n") ? 1 : 0) : 0);

export interface DiffPageInput {
  diff: string;
  /** Read only this file's part of the diff. */
  path?: string;
  /** Character offset into the diff (or into the one file's part) to start from; the cut note gives the next one. */
  offset?: number;
  limit?: number;
  /** The branch's full changed file list, so page one can name files the runner left out of the text. */
  files?: readonly string[];
  /** The runner's truncated flag and cut files, for the same notice. */
  truncated?: boolean;
  cutFiles?: WorkspaceDiff["cutFiles"];
  /** With path: the caller knows this file's diff was cut even when its text carries no marker (a size cut). */
  cut?: boolean;
}

export function pageDiff({ diff, path, offset = 0, limit = DIFF_PAGE_CHARS, files, truncated, cutFiles, cut }: DiffPageInput): { text: string; error?: string } {
  const all = diffSections(diff);
  let body = diff;
  let scope = "the diff";
  let paths = all;
  let sectionCut = false;
  if (path) {
    const i = all.findIndex((s) => s.path === path);
    if (i < 0) return { text: "", error: `No file ${path} in this diff. Files in it:\n${all.map((s) => s.path).join("\n") || "(none)"}` };
    body = diff.slice(all[i]!.start, all[i]!.end);
    sectionCut = !!cut || sectionWasCut(body);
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
  const omitted = path ? [] : omittedDiffFiles({ diff, files, truncated, cutFiles });
  const omittedNotice =
    !path && offset === 0 && omitted.length
      ? `\n[NOT ALL FILES SHOWN: the runner cut or left out ${omitted.length} file(s), so you have NOT seen them in full: ${omitted
          .map((o) => `${o.path} (${o.why === "cut" ? "cut" : "left out"}; ${o.generated ? "generated" : "hand-written"})`)
          .join(", ")}. For each one, ${howToReadFile("<path>")}.]\n`
      : "";
  if (end >= body.length) {
    if (offset === 0) {
      return { text: sectionCut ? `${omittedNotice}${page}\n[DIFF CUT: the runner cut this file's diff; it was NOT shown in full. Read the whole file with tickets file "${path}" at the branch head, or with git in the review copy.]` : `${omittedNotice}${page}` };
    }
    return { text: sectionCut ? `${omittedNotice}${page}\n[This file's diff was cut by the runner; you have NOT read all of it.]` : `${omittedNotice}${page}\n[End of ${scope}: you have now read all of it.]` };
  }
  const rest = body.slice(end);
  const arg = path ? `path "${path}" offset ${end}` : `offset ${end}`;
  // Files not yet started, and the file the cut falls inside (its remainder is still unread).
  const notStarted = paths.filter((s) => s.start >= end).map((s) => s.path);
  const inside = paths.filter((s) => s.start < end).pop();
  const left = [...(inside ? [`${inside.path} (rest of this file)`] : []), ...notStarted];
  const filesNote = path ? "" : `, ${left.length} file(s) left: ${left.join(", ")}`;
  return {
    text: `${omittedNotice}${page}\n[DIFF CUT HERE: characters ${offset}-${end} of ${body.length} of ${scope} shown; ${lineCount(rest)} line(s) not shown${filesNote}. You have NOT read it all. Call review action diff again with ${arg} for the next part, or with path set to one file to read just that file.]`,
  };
}
