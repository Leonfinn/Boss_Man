// BOS-3123: GitHub CI before review runs a branch with main's copy of .github/workflows, so a CI step the branch
// adds or changes first runs on the merge copy. This is the one place that spots such a branch and words the line
// the Ticket page and the reviewer's diff show.

/** The workflow files (under .github/workflows/) in a list of changed paths, sorted, each once. */
export function changedWorkflowFiles(paths: readonly string[]): string[] {
  return [...new Set(paths.filter((p) => /^\.github\/workflows\/.+/.test(p)))].sort();
}

/** One line naming the changed workflow files; empty when there are none. */
export function workflowWarningLine(files: readonly string[]): string {
  if (!files.length) return "";
  const shown = files.slice(0, 3).join(", ") + (files.length > 3 ? ` and ${files.length - 3} more` : "");
  return `This branch changes ${shown}: its new or changed CI steps have not run on GitHub yet, because the check before review uses main's workflows. Their first run will be after review, when the branch is joined with main to merge.`;
}
