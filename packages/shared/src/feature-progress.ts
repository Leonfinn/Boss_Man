// Roadmap progress by stage (BOS-4379): a feature says where its tickets really are, not only how many are done.
export type FeatureProgress = {
  total: number;
  done: number;
  /** Approved by its reviewers and waiting to merge (including work held behind another ticket). */
  approved: number;
  /** Waiting for its quick check. */
  checking: number;
  /** With its reviewers. */
  inReview: number;
  blocked: number;
  /** Ready or in progress, or a ticket with a branch or a run behind it. */
  building: number;
  /** Merged; waiting for go-live or an after-merge check. */
  merged: number;
  /** A ticket with no branch and no run behind it. */
  notStarted: number;
  /** A few words on what holds the approved work, e.g. "held behind the merge-check fixes". */
  held?: string | null;
};

/** The roadmap progress line, e.g. "2 approved, waiting to merge · 1 being built · 0 of 3 done". */
export function featureProgressText(p: FeatureProgress): string;
export function featureProgressText(p: FeatureProgress | null | undefined, fallback: { total: number; done: number }): string;
export function featureProgressText(p: FeatureProgress | null | undefined, fallback?: { total: number; done: number }): string {
  if (!p) return !fallback || fallback.done === 0 ? "Not started" : `${fallback.done} of ${fallback.total} done`;
  const active = p.approved + p.checking + p.inReview + p.blocked + p.building + p.merged;
  if (p.total === 0 || (p.done === 0 && active === 0 && p.notStarted === p.total)) return "Not started";
  const parts: string[] = [];
  if (p.approved) parts.push(`${p.approved} approved, waiting to merge`);
  if (p.held) parts.push(p.held);
  if (p.checking) parts.push(`${p.checking} being checked`);
  if (p.inReview) parts.push(`${p.inReview} in review`);
  if (p.blocked) parts.push(`${p.blocked} blocked`);
  if (p.building) parts.push(`${p.building} being built`);
  if (p.merged) parts.push(`${p.merged} merged, being checked live`);
  if (p.notStarted) parts.push(`${p.notStarted} not started`);
  parts.push(`${p.done} of ${p.total} done`);
  return parts.join(" · ");
}
