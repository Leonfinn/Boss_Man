// BOS-3211 / BOS-4157 / BOS-4881 / BOS-5043: pure release-window wording and types shared between the server
// (apps/server/src/services/release-window.ts) and the web render tests, with no server or database dependencies so
// CI's web-browser job (--filter @boss-man/web...) can load them without @boss-man/server's packages installed.

/** Where the record line lives, as scripts/release-docs-gate.sh reads it. */
export const CHANGELOG_PATH = "CHANGELOG.md";
/** GitHub's workflow folder: a change here makes main's workflows differ from a checked commit's. */
export const WORKFLOW_DIR = ".github/workflows/";

/** BOS-4157 (RCA-013 class C): a Release run failed after putting the version tags on the images, so resuming it needs main's workflows and docs record unchanged. */
export type ReleaseWindowHalfMade = { runId: number; url: string; version: string | null; failedAt: string };
export type ReleaseWindowOpen = {
  record: string;
  openedAt: string;
  closesBy: string;
  /** A Release run still going at the limit kept it open. */
  runGoing?: { id: number; url: string };
  /** A Release run failed after tagging images: stays open until a Release run finishes the release (or the 36-hour limit passes). */
  halfMade?: ReleaseWindowHalfMade;
};

/** Format an ISO instant in UTC as "3 Dec 22:00 UTC". */
export function formatReleaseWindowTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

/** The one wording every screen uses for an open window, e.g. "release window (closes when a Release run releases or is refused, or at 3 Dec 22:00 UTC)". */
export function releaseWindowLabel(w: ReleaseWindowOpen): string {
  return `release window (${releaseWindowCloses(w)})`;
}

/** When it closes, in words: "closes when a Release run releases or is refused, or at 3 Dec 22:00 UTC". A skipped green run leaves it open; a half-made release waits for a Release run to finish the release. */
export function releaseWindowCloses(w: ReleaseWindowOpen): string {
  if (w.halfMade) {
    const ofVersion = w.halfMade.version ? ` of ${w.halfMade.version}` : "";
    const going = w.runGoing ? " (a Release run is going now)" : "";
    return `a half-made release${ofVersion} is waiting to be finished${going}; closes when a Release run finishes the release, or at ${formatReleaseWindowTime(w.closesBy)}`;
  }
  if (w.runGoing) return `closes when the Release run going now releases or is refused, or at ${formatReleaseWindowTime(w.closesBy)}`;
  return `closes when a Release run releases or is refused, or at ${formatReleaseWindowTime(w.closesBy)}`;
}

/** The closing sentence that follows `releaseWindowWhy` on the Merges tab (BOS-4881): never repeats the half-made release opening and always reads as its own sentence. */
export function releaseWindowClosesSentence(w: ReleaseWindowOpen): string {
  const at = formatReleaseWindowTime(w.closesBy);
  if (w.halfMade) {
    const going = w.runGoing ? "A Release run is going now. " : "";
    return `${going}It closes when a Release run finishes the release, or at ${at}.`;
  }
  if (w.runGoing) return `It closes when the Release run going now releases or is refused, or at ${at}.`;
  return `It closes when a Release run releases or is refused, or at ${at}.`;
}

/** Why it is open, for the Merges tab and server_status. */
export function releaseWindowWhy(w: ReleaseWindowOpen): string {
  if (w.halfMade) {
    const ofVersion = w.halfMade.version ? ` of ${w.halfMade.version}` : "";
    return `A half-made release${ofVersion} is waiting to be finished: its Release run failed after adding the version tags to the images, so approved changes to ${WORKFLOW_DIR} and the docs-check line in ${CHANGELOG_PATH} wait until a Release run finishes the release (record ${w.record.slice(0, 12)}).`;
  }
  return `The docs check up to ${w.record.slice(0, 12)} reached main at ${formatReleaseWindowTime(w.openedAt)}. A Release can only use it while main's workflow files and the docs-check line in ${CHANGELOG_PATH} stay as they are, so approved changes to ${WORKFLOW_DIR} and that line wait until a Release run releases or is refused.`;
}
