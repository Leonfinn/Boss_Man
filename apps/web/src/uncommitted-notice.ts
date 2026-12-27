import type { UncommittedFiles } from "@boss-man/shared";

/** BOS-4619: quotes file names for a warning so a newline can't start a line of its own, and caps the list. */
export function quotedFiles(files: string[], max = 10): string {
  const shown = files.slice(0, max).map((f) => JSON.stringify(f));
  const rest = files.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
}

/**
 * BOS-4619: the warning that heads the ticket page's Changes view when the ticket's copy has files that aren't on its
 * branch. The diff includes them, so without this the owner could approve code that isn't committed. Empty when clean,
 * or when an older runner sends no list. Foreign files (BOS-1231) are never the author's to commit.
 */
export function uncommittedNotice(uncommitted: UncommittedFiles | undefined): string {
  if (!uncommitted) return "";
  const files = uncommitted.files ?? [];
  const foreign = uncommitted.foreign ?? [];
  const overlap = files.filter((f) => foreign.includes(f));
  const otherFiles = files.filter((f) => !overlap.includes(f));
  const otherForeign = foreign.filter((f) => !files.includes(f));
  const parts: string[] = [];
  if (overlap.length) {
    parts.push(`Not on the branch: these files in the ticket's copy differ from its branch, which may be behind it or hold an undo of recent commits: ${quotedFiles(overlap)}. The changes below include them, so don't approve until the copy matches the branch.`);
  }
  if (otherFiles.length) {
    if (foreign.length && !overlap.length) {
      parts.push(`Not on the branch: the ticket's copy is on an older commit than its branch, and these files differ from it: ${quotedFiles(otherFiles)}. The changes below include them, so don't approve, and don't commit them: that would undo newer commits on the branch.`);
    } else {
      parts.push(`Not on the branch: these files have uncommitted changes: ${quotedFiles(otherFiles)}. The changes below include work that hasn't been committed, so don't approve until the agent commits or removes them.`);
    }
  }
  if (otherForeign.length) {
    parts.push(`Not on the branch: these files in the ticket's copy come from newer commits on the branch, not this ticket: ${quotedFiles(otherForeign)}. The changes below include them, so don't approve until the copy is back at its branch head.`);
  }
  return parts.join(" ");
}
