// BOS-4147: DB and diff reads behind the apps/site/ per-engine screenshot gate at move-to-review, review diff, and
// review approval; the pure rules live in site-shots-gate.ts. Mirrors render-check-move.ts: a project without a repo,
// or a diff the runner cannot supply, skips cleanly so a runner outage cannot freeze moves or reviews.
import { and, asc, desc, eq, inArray, like, min } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, reviewRequests, ticketImageOpens, ticketImages, ticketReviews, tickets, ticketTransitions } from "../db/schema.js";
import {
  countingSiteShots,
  missingSiteSlots,
  siteFiles,
  siteShotsMoveRefusal,
  siteShotsReviewRefusal,
  slotLabel,
  type SiteShotFacts,
} from "./site-shots-gate.js";

type DiffReads = {
  diff(ticketId: string, companyId?: string): Promise<WorkspaceDiff>;
};

/**
 * The branch's apps/site/ files, or null when they can't be told. With staleBase set the runner couldn't measure from main
 * (GitHub unreachable, say), so the list can hold main's own site edits: judging it would refuse a ticket that never
 * touched the site, with no way round.
 */
async function branchSiteFiles(review: DiffReads, ticketId: string, companyId: string): Promise<string[] | null> {
  const d = await review.diff(ticketId, companyId).catch(() => null);
  return !d || d.staleBase ? null : siteFiles(d);
}

/**
 * When the ticket was last sent back for changes, or null. Read from ticket_reviews, which gets one row when a whole round
 * fails (or the owner sends it back), not from one reviewer's verdict: a colleague still reviewing the same round must be
 * able to approve on its pictures. A send-back whose changes were all overruled doesn't count, because the same code goes on.
 */
async function lastSentBackAt(db: Db, ticketId: string): Promise<Date | null> {
  const sentBack = await db
    .select({ at: ticketReviews.createdAt })
    .from(ticketReviews)
    .where(and(eq(ticketReviews.ticketId, ticketId), eq(ticketReviews.verdict, "changes_requested")))
    .orderBy(desc(ticketReviews.createdAt));
  if (!sentBack.length) return null;
  const asked = await db
    .select({ round: reviewRequests.round, status: reviewRequests.status, from: reviewRequests.createdAt, to: reviewRequests.decidedAt })
    .from(reviewRequests)
    .where(and(eq(reviewRequests.ticketId, ticketId), inArray(reviewRequests.status, ["changes_requested", "overruled"])));
  const standing = new Set(asked.filter((r) => r.status === "changes_requested").map((r) => r.round));
  // An overruled row's decidedAt is when it was overruled, so the send-back it caused lies between its two times.
  const overruled = asked.filter((r) => r.status === "overruled" && !standing.has(r.round));
  return sentBack.find((s) => !overruled.some((r) => r.to && r.from <= s.at && s.at <= r.to))?.at ?? null;
}

async function loadSiteShots(db: Db, ticketId: string, companyId: string, ticketCreatedAt: Date): Promise<SiteShotFacts[]> {
  // The first in_progress transition (falling back to ticket creation), as in render-check-move.ts, or the last send-back
  // if later: after one, the page may have changed and the old pictures no longer show it. A merge of main alone, or a
  // failed check, moves neither, so it costs no new pictures.
  const [started] = await db
    .select({ at: min(ticketTransitions.at) })
    .from(ticketTransitions)
    .where(and(eq(ticketTransitions.ticketId, ticketId), eq(ticketTransitions.toState, "in_progress")));
  const start = started?.at ? new Date(started.at) : ticketCreatedAt;
  const sentBack = await lastSentBackAt(db, ticketId);
  const since = sentBack && sentBack > start ? sentBack : start;
  const rows = await db
    .select({
      id: ticketImages.id,
      name: ticketImages.name,
      caption: ticketImages.caption,
      agentId: ticketImages.agentId,
      createdAt: ticketImages.createdAt,
    })
    .from(ticketImages)
    .where(and(eq(ticketImages.ticketId, ticketId), eq(ticketImages.companyId, companyId), like(ticketImages.type, "image/%")))
    .orderBy(asc(ticketImages.createdAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    caption: r.caption,
    byAgent: !!r.agentId,
    current: r.createdAt.getTime() >= since.getTime(),
  }));
}

async function openedImageIds(db: Db, companyId: string, agentId: string | null, imageIds: readonly string[]): Promise<Set<string>> {
  if (!agentId || !imageIds.length) return new Set();
  const rows = await db
    .select({ imageId: ticketImageOpens.imageId })
    .from(ticketImageOpens)
    .where(and(eq(ticketImageOpens.companyId, companyId), eq(ticketImageOpens.agentId, agentId), inArray(ticketImageOpens.imageId, [...imageIds])));
  return new Set(rows.map((r) => r.imageId));
}

export async function siteCheckForMove(
  db: Db,
  review: DiffReads,
  input: { ticketId: string; companyId: string },
): Promise<{ refusal?: string; skipped?: boolean; site?: boolean }> {
  const [t] = await db
    .select({ url: projects.repoUrl, createdAt: tickets.createdAt })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, input.companyId)));
  if (!t?.url) return {};
  const files = await branchSiteFiles(review, input.ticketId, input.companyId);
  if (!files) return { skipped: true };
  if (!files.length) return {};
  const images = await loadSiteShots(db, input.ticketId, input.companyId, t.createdAt);
  const refusal = siteShotsMoveRefusal({ files, images });
  return refusal ? { refusal, site: true } : { site: true };
}

export async function siteReviewCheck(
  db: Db,
  review: DiffReads,
  input: { ticketId: string; companyId: string; reviewerAgentId: string },
): Promise<string | null> {
  const [t] = await db
    .select({ url: projects.repoUrl, createdAt: tickets.createdAt })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, input.companyId)));
  if (!t?.url) return null;
  const files = await branchSiteFiles(review, input.ticketId, input.companyId);
  if (!files?.length) return null;
  const images = await loadSiteShots(db, input.ticketId, input.companyId, t.createdAt);
  const openedIds = await openedImageIds(
    db,
    input.companyId,
    input.reviewerAgentId,
    images.map((i) => i.id),
  );
  return siteShotsReviewRefusal({ files, images, openedIds });
}

/** Summary block shown in `review diff` for apps/site/ branches, listing each site screenshot's open_attachment id and status. */
export async function siteDiffShotsBlock(
  db: Db,
  input: { ticketId: string; companyId: string; ticketCreatedAt: Date; reviewerAgentId: string | null; diff: Pick<WorkspaceDiff, "files">; staleBase: string | undefined },
): Promise<string> {
  if (!siteFiles(input.diff).length) return "";
  // The approval check is skipped on such a diff (branchSiteFiles), so say so rather than ask for pictures.
  if (input.staleBase) return "Website screenshots: the list below has apps/site/ files, but they may be main's, so Boss Man can't check the screenshots. If this ticket changes the website, open its Chromium and WebKit screenshots yourself before approving.\n\n";
  const images = await loadSiteShots(db, input.ticketId, input.companyId, input.ticketCreatedAt);
  const counting = countingSiteShots(images);
  const missing = missingSiteSlots(images);
  const openedIds = await openedImageIds(
    db,
    input.companyId,
    input.reviewerAgentId,
    counting.map((c) => c.shot.id),
  );

  const lines: string[] = ["Website screenshots (apps/site/ change — approving requires opening every listed screenshot with open_attachment):"];
  for (const c of counting) {
    const desc = c.shot.caption ? `${c.shot.name} (${c.shot.caption})` : c.shot.name;
    const status = openedIds.has(c.shot.id) ? "opened" : "NOT YET OPENED";
    lines.push(`- [${slotLabel(c.slot)}] ${desc} — open_attachment id="${c.shot.id}" (${status})`);
  }
  if (missing.length) {
    lines.push(`Missing required slots: ${missing.map(slotLabel).join("; ")} (request changes so the author attaches them).`);
  }
  return `${lines.join("\n")}\n\n`;
}
