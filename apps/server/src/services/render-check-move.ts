// BOS-2511 (DR-075): the reads behind the screen-change check at the move to review; the rule itself is the pure
// render-check-gate.ts. It asks for the diff itself (through the review service), so it doesn't depend on the check
// queue switch the way checkRequests.reviewRefusal does. A project without a repo, or a diff the runner can't give,
// skips the check (as the other diff-based review checks do), so a runner outage can't freeze every move.
import { and, eq, min, sql } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, ticketImages, tickets, ticketTransitions } from "../db/schema.js";
import { hasSeededMarker, isLayoutCandidatePath, layoutFiles, MARKER_PREFIX_BYTES, renderCheckRefusal, renderTestCandidates } from "./render-check-gate.js";
import { omittedDiffFiles } from "./review-diff-page.js";
import { fetchDiffPaths, type DiffPathPin } from "./list-guard-move.js";

type Reads = {
  diff(ticketId: string, companyId?: string): Promise<WorkspaceDiff>;
  readFile(ticketId: string, path: string, companyId?: string): Promise<{ text: string; truncated: boolean }>;
  /** BOS-4661: one file's diff, for a changed screen file the runner cut out of the full diff. */
  diffPath?(ticketId: string, path: string, companyId?: string, pin?: DiffPathPin): Promise<{ diff: string; truncated: boolean; cut?: boolean }>;
  /** BOS-4661: whether the runner can fetch one file's diff, so an older runner is not asked for a full diff per file. */
  canDiffPath?(ticketId: string, companyId?: string): Promise<boolean>;
};

/** BOS-4661: read the changed screen files' diffs that the runner cut, so a big snapshot can't hide a page's JSX. */
async function completeLayoutDiff(review: Reads, ticketId: string, companyId: string, d: WorkspaceDiff): Promise<WorkspaceDiff> {
  if (!d.truncated || !review.diffPath) return d;
  if (review.canDiffPath && !(await review.canDiffPath(ticketId, companyId).catch(() => false))) return d;
  const omitted = new Set(omittedDiffFiles({ diff: d.diff, files: d.files.map((f) => f.path), truncated: d.truncated, cutFiles: d.cutFiles }).map((o) => o.path));
  const missing = d.files.map((f) => f.path).filter((p) => isLayoutCandidatePath(p) && omitted.has(p));
  if (!missing.length) return d;
  const fetched = await fetchDiffPaths(review, ticketId, companyId, missing, { baseCommit: d.baseCommit, head: d.head });
  const extra = fetched.filter(Boolean).join("\n");
  return extra ? { ...d, diff: `${d.diff}\n${extra}` } : d;
}

export async function renderCheckForMove(db: Db, review: Reads, input: { ticketId: string; companyId: string; noVisualChange?: string }): Promise<{ refusal?: string; skipped?: boolean; layout?: boolean }> {
  const [t] = await db.select({ url: projects.repoUrl, createdAt: tickets.createdAt }).from(tickets).innerJoin(projects, eq(projects.id, tickets.projectId)).where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, input.companyId)));
  if (!t?.url) return {};
  const raw = await review.diff(input.ticketId, input.companyId).catch(() => null);
  if (!raw) return { skipped: true };
  const d = await completeLayoutDiff(review, input.ticketId, input.companyId, raw);
  const layout = layoutFiles(d);
  if (!layout.length) return {};
  if (input.noVisualChange?.trim()) return { layout: true };
  // A truncated read still holds the imports and helpers at the top, which is what the test check reads.
  const tests = await Promise.all(renderTestCandidates(d).map(async (path) => ({ path, text: await review.readFile(input.ticketId, path, input.companyId).then((f) => f.text, () => null) })));
  // "Since the ticket started": the before shot comes before any commit, so the branch's first commit is too late a bound.
  // Tickets from before transitions were recorded fall back to their creation time.
  const [started] = await db.select({ at: min(ticketTransitions.at) }).from(ticketTransitions).where(and(eq(ticketTransitions.ticketId, input.ticketId), eq(ticketTransitions.toState, "in_progress")));
  const since = started?.at ? new Date(started.at) : t.createdAt;
  const rows = await db
    .select({ name: ticketImages.name, caption: ticketImages.caption, agentId: ticketImages.agentId, type: ticketImages.type, createdAt: ticketImages.createdAt, head: sql<Uint8Array>`substring(${ticketImages.bytes} from 1 for ${MARKER_PREFIX_BYTES})` })
    .from(ticketImages)
    .where(and(eq(ticketImages.ticketId, input.ticketId), eq(ticketImages.companyId, input.companyId), sql`${ticketImages.type} like 'image/%'`));
  const images = rows.map((i) => ({ name: i.name, caption: i.caption, byAgent: !!i.agentId, seeded: i.type === "image/png" && hasSeededMarker(i.head), sinceStart: i.createdAt.getTime() >= since.getTime() }));
  const refusal = renderCheckRefusal({ layout, tests, images });
  return refusal ? { refusal, layout: true } : { layout: true };
}
